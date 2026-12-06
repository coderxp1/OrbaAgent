import {importProjectFont, projectFonts} from "./project-fonts";
import {recordArtifactReview} from "./project-worker-artifacts";
import {reviewProjectBuild} from "./project-visual-review";
import { generateProjectImage, projectImageEnabled } from "./project-image";
import type {CallerIdentity} from "@orbaagent/shared";
import type {ITool} from "@orbaagent/agent-runtime";
import {artifactsForRun,openProjectWorkerDatabase,markManagedProjectRun} from "./project-worker-state";
import {collectProjectSnapshot} from "./project-worker-snapshot";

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
        try {
          const font=await importProjectFont(args.family as keyof typeof projectFonts,command,context,output.toolCallId);
          return {...output,success:true,output:JSON.stringify(font)};
        }catch{return {...output,success:false,error:"The local font transfer could not be verified."};}
      }),
    ...(reviewPolicy.sshConfig && projectImageEnabled(identity) ? [tool("project_generate_image",
      "Generate optimized original photography and save the image directly in this authorized project. First create at least one source file. Use the returned relative filename and add meaningful alt text.",
      {prompt:{type:"string",description:"Art direction with subject, setting, composition, crop and natural lighting."}},
      async(args,context)=>{
        const output={name:"project_generate_image",toolCallId:String(args._toolCallId??""),output:""};
        if(context.userId!==scope.owner||context.tenantId!==scope.tenant||context.agentRunId!==run||
          typeof args.prompt!=="string"||!args.prompt.trim()||args.prompt.length>2400)
          return {...output,success:false,error:"Image request is invalid or unauthorized."};
        const dispatch=artifactsForRun(dbPath,scope);
        if(!dispatch) return {...output,success:false,error:"Create a project file before preparing an image."};
        validatedDispatch=undefined;
        try {
          const image=await generateProjectImage(args.prompt,context,scope,dispatch,signal,reviewPolicy.sshConfig);
          return {...output,success:true,output:JSON.stringify(image)};
        }catch{return {...output,success:false,error:"The generated image could not be verified and saved to the project."};}
      })] : []),
    tool("project_validate","Run a project-specific validation command in the isolated workspace. Pass the executable and arguments separately. Use the actual framework build or a file and behavior check appropriate for the deliverable.",
      {argv:{type:"array",items:{type:"string"},description:"Executable and arguments, as an array of strings."}},async(args,context)=>{
        validatedDispatch = undefined;
        const result = await command.execute(args,context);
        if (result.success && typeof result.metadata?.dispatchId === "string") validatedDispatch=result.metadata.dispatchId;
        return {...result,name:"project_validate"};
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
    tool("project_publish","Publish the current project after a successful validation command. For renderable projects produce a working index.html in the workspace or a built static output. Call this only after checking the actual files and correcting all failures.",
      {},async(args,context)=>{
        const output={name:"project_publish",toolCallId:String(args._toolCallId??""),output:""};
        if(context.userId!==scope.owner||context.tenantId!==scope.tenant||context.agentRunId!==run)
          return {...output,success:false,error:"Project task authorization mismatch."};
        try {
          const dispatch=artifactsForRun(dbPath,scope);
          if(!dispatch || dispatch.id!==validatedDispatch) return {...output,success:false,error:"Run a successful validation command before publishing."};
          const artifact=await collectProjectSnapshot(dbPath,{...scope,project:dispatch.project},dispatch.id,signal,reviewPolicy.required,reviewPolicy.sshConfig);
          return {...output,success:true,output:JSON.stringify({project:dispatch.project,artifact:artifact.id,sha256:artifact.sha256,reviewId:visualReview?.reviewId,buildId:dispatch.id})};
        }catch{return {...output,success:false,error:"Project publication could not be verified."};}
      })
  ];
}
