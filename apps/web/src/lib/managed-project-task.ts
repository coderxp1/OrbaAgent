import {inspectRenderedSite} from "./orba-inspection";
import {museBuildFiles} from "./muse-build";
import {importProjectFont, projectFonts} from "./project-fonts";
import {publishProjectSnapshot, recordArtifactReview} from "./project-worker-artifacts";
import {reviewProjectBuild} from "./project-visual-review";
import { generateProjectImage, projectImageEnabled } from "./project-image";
import { generateProjectVideo, projectVideoEnabled } from "./project-video";
import type {CallerIdentity} from "@orbaagent/shared";
import type {ITool} from "@orbaagent/agent-runtime";
import {artifactsForRun,openProjectWorkerDatabase,markManagedProjectRun,recordAssetCheckpoint} from "./project-worker-state";
import {fetchProjectSnapshot,snapshotDigest} from "./project-worker-snapshot";
import {formatProjectProblems,validateProjectHtml,validateProjectReferences} from "./project-reference-validation";

const writeScript = "const f=require('fs'),p=require('path');const [name,...chunks]=process.argv.slice(1);f.mkdirSync(p.dirname(name),{recursive:true});const tmp=name+'.orba-'+require('crypto').randomUUID();try{f.writeFileSync(tmp,Buffer.from(chunks.join(''),'base64'),{flag:'wx',mode:384});f.renameSync(tmp,name)}finally{f.rmSync(tmp,{force:true})}";
const allowedPath = /^(?:[\w@.+() -]+\/)*[\w@.+() -]+$/;

export function projectConversationExists(identity: CallerIdentity, conversation: unknown) {
  const path = process.env.ORBA_PROJECT_WORKER_STATE_DB;
  if (!path || !identity.authenticated || identity.userId !== process.env.ORBA_PROJECT_WORKER_USER ||
      identity.tenantId !== process.env.ORBA_PROJECT_WORKER_TENANT || typeof conversation !== "string") return false;
  const db = openProjectWorkerDatabase(path);
  try {
    return Boolean(db.prepare("SELECT 1 FROM worker_projects WHERE tenant=? AND owner=? AND conversation=?")
      .get(identity.tenantId,identity.userId,conversation));
  } finally {db.close();}
}

export function managedProjectTools(command:ITool, identity:CallerIdentity, conversation:string, run:string, signal:AbortSignal, reviewPolicy: {required:boolean;photography:boolean;sshConfig?:string} = {required:false,photography:false}): ITool[] {
  const dbPath = process.env.ORBA_PROJECT_WORKER_STATE_DB!;
  markManagedProjectRun(dbPath,run);
  const scope = {tenant:identity.tenantId,owner:identity.userId,conversation,run};
  function tool(name:string, description:string, properties:Record<string,{type:string;description:string;items?:{type:string}}>,
    execute:ITool["execute"]):ITool {
    const parameters = {type:"object" as const,properties,required:Object.keys(properties),additionalProperties:false};
    return {definition:{name,description,parameters},
      metadata:{...command.metadata!,name,description,parameters},execute};
  }
  let validatedDispatch: string | undefined;
  // Digest of the exact snapshot that passed server-side validation.
  // Publication is bound to this digest: any later change to the workspace
  // (including a generated image) requires a fresh validation, and publish
  // re-fetches and compares before it may publish those files.
  let validatedSnapshotDigest: string | undefined;
  let visualReview: Awaited<ReturnType<typeof reviewProjectBuild>> | undefined;
  return [
    command,
    tool("project_read_file","Read the current UTF-8 source file from its isolated project. Use index.html for a standalone site at the project root.",
      {path:{type:"string",description:"Relative path of the project file."}},async(args,context)=>{
        const output={name:"project_read_file",toolCallId:String(args._toolCallId??""),output:""};
        if(typeof args.path!=="string"||args.path.length>200||!allowedPath.test(args.path)||
          args.path.split("/").some(part=>part==="."||part===".."||part.startsWith(".git")))
          return {...output,success:false,error:"Invalid project file path."};
        const script="const f=require('fs');const p=process.argv[1];if(f.statSync(p).size>24000)process.exit(2);process.stdout.write(f.readFileSync(p,'utf8'))";
        const result=await command.execute({...args,argv:["/usr/bin/orba-node","-e",script,args.path]},context);
        return {...result,name:output.name};
      }),
    tool("project_write_file","Create or replace a UTF-8 project file inside the isolated workspace. Use a relative filename and write one file per tool call. Content limit is 16 KiB per file.",
      {path:{type:"string",description:"Relative project filename, for example index.html."},
       content:{type:"string",description:"Complete file contents."}},async(args,context)=>{
        const output={name:"project_write_file",toolCallId:String(args._toolCallId??""),output:""};
        if(typeof args.path!=="string"||args.path.length>200||!allowedPath.test(args.path)||
          args.path.split("/").some(part=>part==="."||part===".."||part.startsWith(".git"))||
          typeof args.content!=="string"||Buffer.byteLength(args.content)>16*1024)
          return {...output,success:false,error:"Invalid project file path or file exceeds 16 KiB."};
        const chunks=Buffer.from(args.content).toString("base64").match(/.{1,3500}/g)??[];
        const result=await command.execute({...args,argv:["/usr/bin/orba-node","-e",writeScript,args.path,...chunks]},context);
        if(result.success) {validatedDispatch=undefined;validatedSnapshotDigest=undefined;}
        return {...result,name:output.name};
      }),
    tool("project_import_font",
      "Import a licensed local font into this project. Create a source file first, then link the returned stylesheet relative to your page and use the exact returned font family. No external font requests are needed.",
      {family:{type:"string",description:"Font ID: " + Object.keys(projectFonts).join(", ")}},async(args,context)=>{
        const output={name:"project_import_font",toolCallId:String(args._toolCallId??""),output:""};
        if(context.userId!==scope.owner||context.tenantId!==scope.tenant||context.agentRunId!==run||
          typeof args.family!=="string"||!Object.hasOwn(projectFonts,args.family))
          return {...output,success:false,error:"Font request is invalid or unauthorized."};
        if(!artifactsForRun(dbPath,scope)) return {...output,success:false,error:"Create a project file before importing a font."};
        validatedDispatch=undefined;
        validatedSnapshotDigest=undefined;
        try {
          const font=await importProjectFont(args.family as keyof typeof projectFonts,command,context,output.toolCallId);
          return {...output,success:true,output:JSON.stringify(font)};
        }catch{return {...output,success:false,error:"The local font transfer could not be verified."};}
      }),
    // The image tool transfers through the signed worker import, whose
    // sshConfig defaults to the standard worker dispatch config; the
    // review guest is only an override for review-routed projects.
    // Gating registration on the review guest left managed projects
    // with no image tool at all while the workflow directed the model
    // to use it (staging, 2026-12-08: "not registered in the Agent
    // Capability Registry" on every Bean & Leaf imagery attempt).
    ...(projectImageEnabled(identity) ? [tool("project_generate_image",
      "Generate optimized original photography and save the image directly in this authorized project under assets/. First create at least one source file. The tool returns the project-relative path (assets/orba-image-...webp). Reference it relative to each file that uses it: a file at the project root uses the path unchanged, a file in a subfolder prefixes one ../ per folder level. Never start the reference with a slash. Add meaningful alt text.",
      {prompt:{type:"string",description:"Art direction with subject, setting, composition, crop and natural lighting."}},
      async(args,context)=>{
        const output={name:"project_generate_image",toolCallId:String(args._toolCallId??""),output:""};
        if(context.userId!==scope.owner||context.tenantId!==scope.tenant||context.agentRunId!==run||
          typeof args.prompt!=="string"||!args.prompt.trim()||args.prompt.length>2400)
          return {...output,success:false,error:"Image request is invalid or unauthorized."};
        const dispatch=artifactsForRun(dbPath,scope);
        if(!dispatch) return {...output,success:false,error:"Create a project file before preparing an image."};
        validatedDispatch=undefined;
        validatedSnapshotDigest=undefined;
        try {
          const image=await generateProjectImage(args.prompt,context,scope,dispatch,signal,reviewPolicy.sshConfig);
          recordAssetCheckpoint(dbPath,scope,dispatch.project,image.checkpoint);
          return {...output,success:true,output:JSON.stringify({path:image.path,sha256:image.sha256,width:image.width,height:image.height,model:image.model})};
        }catch(error){console.error("[ProjectImage] generation/verification failed:",error instanceof Error?error.message:String(error));return {...output,success:false,error:"The generated image could not be verified and saved to the project."};}
      })] : []),
    ...(projectVideoEnabled(identity) ? [tool("project_generate_video",
      "Request an original video for this project through Orba's approved video architecture — HeyGen via the Video Studio (Langdock) integration. If the identical video already completed in this conversation, the tool installs its verified MP4 into the project under assets/ and returns the project-relative path (assets/orba-video-...mp4); reference it relative to each file that uses it, never starting with a slash, in a <video autoplay muted loop playsinline> element with a poster image. Otherwise the tool submits the request to Video Studio and reports the submission: the finished video is delivered in this conversation when rendered, and NO video file exists in the project until then — in that case build with a poster image and do not reference a video file. First create at least one source file.",
      {prompt:{type:"string",description:"Art direction for the clip: subject, setting, camera motion, lighting and mood."}},
      async(args,context)=>{
        const output={name:"project_generate_video",toolCallId:String(args._toolCallId??""),output:""};
        if(context.userId!==scope.owner||context.tenantId!==scope.tenant||context.agentRunId!==run||
          typeof args.prompt!=="string"||!args.prompt.trim()||args.prompt.length>2400)
          return {...output,success:false,error:"Video request is invalid or unauthorized."};
        const dispatch=artifactsForRun(dbPath,scope);
        if(!dispatch) return {...output,success:false,error:"Create a project file before preparing a video."};
        validatedDispatch=undefined;
        validatedSnapshotDigest=undefined;
        try {
          const outcome=await generateProjectVideo(args.prompt,context,scope,dispatch,signal,reviewPolicy.sshConfig);
          if(outcome.kind==="installed") {
            recordAssetCheckpoint(dbPath,scope,dispatch.project,outcome.checkpoint);
            return {...output,success:true,output:JSON.stringify({path:outcome.path,sha256:outcome.sha256,size:outcome.size,provider:"heygen-langdock"}),
              metadata:{verification:{verified:true},path:outcome.path}};
          }
          if(outcome.kind==="submitted")
            return {...output,success:true,output:JSON.stringify({submitted:true,note:outcome.message}),
              metadata:{submitted:true}};
          return {...output,success:false,error:outcome.message};
        }catch{return {...output,success:false,error:"The video request could not be completed through the Video Studio path."};}
      })] : []),
    tool("project_validate","Run a project-specific validation command in the isolated workspace. Pass the executable and arguments separately. Use the actual framework build or a file and behavior check appropriate for the deliverable. The command result is reported, but validation only succeeds when Orba's server-side deliverable check also passes on the actual project files: every local reference in the project's HTML and CSS must resolve to a file in the project, and every HTML page must be a complete document (doctype and html root element).",
      {argv:{type:"array",items:{type:"string"},description:"Executable and arguments, as an array of strings."}},async(args,context)=>{
        validatedDispatch = undefined;
        validatedSnapshotDigest = undefined;
        const result = await command.execute(args,context);
        if (!result.success || typeof result.metadata?.dispatchId !== "string")
          return {...result,name:"project_validate"};
        const dispatchId = result.metadata.dispatchId;
        try {
          const dispatch = artifactsForRun(dbPath,scope);
          if (!dispatch || dispatch.id !== dispatchId)
            return {...result,name:"project_validate",success:false,output:process.env.ORBA_MUSE_SELECTOR === "true" ? "" : result.output,
              error:"Server-side validation could not be bound to the current project state."};
          const {files: snapshot} = await fetchProjectSnapshot({...scope,project:dispatch.project},dispatchId,signal,false,reviewPolicy.sshConfig);
          const files = museBuildFiles(snapshot, process.env.ORBA_MUSE_SELECTOR === "true" && !reviewPolicy.required);
          const problems = [...validateProjectReferences(files),...validateProjectHtml(files)];
          if (problems.length)
            return {...result,name:"project_validate",success:false,output:process.env.ORBA_MUSE_SELECTOR === "true" ? "" : result.output,
              error:"Server-side deliverable validation failed:\n" + formatProjectProblems(problems)};
          if (process.env.ORBA_MUSE_SELECTOR==="true" && process.env.ORBA_PROJECT_VISUAL_REVIEW_ENABLED==="true" &&
              !reviewPolicy.required && files===snapshot && files.has("index.html") && !files.has("package.json")) {
            const review=await fetchProjectSnapshot({...scope,project:dispatch.project},dispatchId,signal,true,reviewPolicy.sshConfig);
            if (snapshotDigest(review.files)!==snapshotDigest(snapshot)) throw Error("Snapshot changed");
            const measurements=inspectRenderedSite(review.captures);
            const issues=measurements.flatMap(item=>item.findings);
            if (issues.length) return {...result,name:"project_validate",success:false,output:"",
              error:"Browser inspection failed. Repair and revalidate: "+issues.join("; ").slice(0,1800)};
            result.output=JSON.stringify({command:result.output,measurements});
          }
          validatedDispatch = dispatchId;
          validatedSnapshotDigest = snapshotDigest(snapshot);
          return {...result,name:"project_validate"};
        } catch {
          return {...result,name:"project_validate",success:false,output:process.env.ORBA_MUSE_SELECTOR === "true" ? "" : result.output,
            error:"Server-side validation could not inspect the current project snapshot. Keep generated dependencies outside the snapshot. For Vite, build dist/index.html with relative URLs."};
        }
      }),
    ...(reviewPolicy.sshConfig && process.env.ORBA_PROJECT_VISUAL_REVIEW_ENABLED === "true" ? [tool("project_visual_review",
      "Inspect actual rendered desktop, tablet and mobile captures using IONOS vision. Apply actionable findings before building and reviewing again.",
      {},
      async(args,context)=>{
        const output={name:"project_visual_review",toolCallId:String(args._toolCallId??""),output:""};
        if(context.userId!==scope.owner||context.tenantId!==scope.tenant||context.agentRunId!==run)
          return {...output,success:false,error:"Project review authorization mismatch."};
        const dispatch=artifactsForRun(dbPath,scope);
        visualReview=undefined;
        if(!dispatch || dispatch.id!==validatedDispatch)
          return {...output,success:false,error:"Validate the current project before requesting visual review."};
        try {
          visualReview=await reviewProjectBuild({...scope,project:dispatch.project},dispatch.id,run,conversation,signal,reviewPolicy.photography,dbPath,reviewPolicy.sshConfig);
          const certified=visualReview.decision==="accepted";
          const recorded=recordArtifactReview(dbPath,{...scope,project:dispatch.project},dispatch.id,
            certified?"reviewed":"incomplete",visualReview);
          return {...output,success:recorded && certified,metadata:recorded?visualReview:undefined,
            output:recorded?JSON.stringify(visualReview):"Review evidence did not match the delivered version."};
        }catch{
          recordArtifactReview(dbPath,{...scope,project:dispatch.project},dispatch.id,"incomplete");
          return {...output,success:false,error:"The isolated render or IONOS review could not be verified."};
        }
      })] : []),
    tool("project_publish","Publish the current project after server-side validation passes. Publication re-fetches the project files, refuses if they changed after validation, and refuses with an itemized list if any local HTML or CSS reference does not resolve to a project file. For renderable projects produce a working index.html in the workspace or a built static output. Call this only after checking the actual files and correcting all failures.",
      {},async(args,context)=>{
        const output={name:"project_publish",toolCallId:String(args._toolCallId??""),output:""};
        if(context.userId!==scope.owner||context.tenantId!==scope.tenant||context.agentRunId!==run)
          return {...output,success:false,error:"Project task authorization mismatch."};
        const dispatch=artifactsForRun(dbPath,scope);
        if(!dispatch || dispatch.id!==validatedDispatch || !validatedSnapshotDigest)
          return {...output,success:false,error:"Run a successful validation before publishing."};
        try {
          const {files: snapshot}=await fetchProjectSnapshot({...scope,project:dispatch.project},dispatch.id,signal,false,reviewPolicy.sshConfig);
          if(snapshotDigest(snapshot)!==validatedSnapshotDigest)
            return {...output,success:false,error:"Project files changed after validation. Run project_validate again before publishing."};
          const files = museBuildFiles(snapshot, process.env.ORBA_MUSE_SELECTOR === "true" && !reviewPolicy.required);
          const problems=[...validateProjectReferences(files),...validateProjectHtml(files)];
          if(problems.length)
            return {...output,success:false,error:"Server-side deliverable validation failed:\n" + formatProjectProblems(problems)};
          if(reviewPolicy.required && ![...files.keys()].some(path=>/(^|\/)index\.html$/i.test(path)))
            return {...output,success:false,error:"No validated HTML entry point"};
          const artifact=publishProjectSnapshot(dbPath,{...scope,project:dispatch.project},dispatch.id,files,
            reviewPolicy.required?validatedSnapshotDigest:undefined);
          return {...output,success:true,output:JSON.stringify({project:dispatch.project,artifact:artifact.id,sha256:artifact.sha256,reviewId:visualReview?.reviewId,buildId:dispatch.id})};
        }catch{return {...output,success:false,error:"Project publication could not be verified."};}
      })
  ];
}
