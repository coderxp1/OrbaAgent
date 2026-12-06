import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import type { ITool } from "@orbaagent/agent-runtime";
import { importProjectFont, projectFonts } from "./project-fonts";

it("installs verified fonts and licenses in the isolated project and safely reuses them", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "orba-test-fonts-"));
  const library = new URL("../../public", import.meta.url);
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(join(fileURLToPath(library), ".."));
  const command: Pick<ITool, "execute"> = {
    execute: async (args) => {
      const argv = args.argv as string[];
      expect(JSON.stringify(argv).length).toBeLessThan(32 * 1024);
      execFileSync(process.execPath, argv.slice(1), { cwd:workspace });
      return { name:"project_run_command",toolCallId:"font",output:"",success:true };
    },
  };
  try {
    for (const id of Object.keys(projectFonts) as (keyof typeof projectFonts)[]) {
      const first = await importProjectFont(id,command,{} as Parameters<ITool["execute"]>[1],"font");
      expect(await importProjectFont(id,command,{} as Parameters<ITool["execute"]>[1],"font")).toEqual(first);
      expect(readFileSync(join(workspace,first.font)).toString("ascii",0,4)).toBe("wOF2");
      expect(readFileSync(join(workspace,first.license),"utf8")).toContain("SIL Open Font License, Version 1.1");
      expect(readFileSync(join(workspace,first.stylesheet),"utf8")).toContain('url("./latin.woff2")');
    }
  } finally {
    cwd.mockRestore();
    rmSync(workspace,{recursive:true,force:true});
  }
});
