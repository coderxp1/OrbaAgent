import {createHash} from "node:crypto";
import {technicalFindingsForLayout} from "./project-visual-review";

export function inspectRenderedSite(captures:unknown) {
  const widths=[1440,768,390];
  if (!Array.isArray(captures) || captures.length!==3) throw Error("Missing browser evidence");
  return widths.map((width,i)=>{
    const capture=captures[i];
    if (capture?.width!==width || typeof capture.base64!=="string" || capture.base64.length>700000)
      throw Error("Invalid browser evidence");
    const bytes=Buffer.from(capture.base64,"base64"), layout=capture.layout;
    if (bytes[0]!==255 || bytes[1]!==216 || createHash("sha256").update(bytes).digest("hex")!==capture.sha256 ||
        layout?.width!==width || typeof layout.hasVisibleHeading!=="boolean" ||
        typeof layout.horizontalOverflow!=="boolean" || !Number.isSafeInteger(layout.brokenImages))
      throw Error("Inconsistent browser evidence");
    const findings=technicalFindingsForLayout(layout,width);
    if (!layout.hasVisibleHeading) findings.push("Missing visible heading at "+width+"px");
    if (layout.clippedHeadings) findings.push("Clipped heading at "+width+"px");
    return {width,digest:capture.sha256,findings};
  });
}
