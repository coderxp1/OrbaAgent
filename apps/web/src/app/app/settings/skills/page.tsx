"use client";

import { BookOpen, Plus, Search, Settings, Upload } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";

type Skill = {
  id: string;
  name: string;
  description: string;
  markdown: string;
  version: number;
  enabled: number;
  license?: string;
  ownership: "personal" | "system";
};
const tabs = ["Installed", "System", "Personal"] as const;
const button = "rounded-lg border border-zinc-700 px-3 py-2 text-sm hover:bg-zinc-800 disabled:opacity-50";
const field = "w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100";

async function request(method="GET", data?: object) {
  const response = await fetch("/api/skills", {
    method,
    cache:"no-store",
    ...(data ? { headers:{"Content-Type":"application/json"}, body:JSON.stringify(data) } : {}),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Skills request failed.");
  return result;
}

export default function SkillsPage() {
  const [skills, setSkills] = useState<Skill[]>([]);
  const [tab, setTab] = useState<typeof tabs[number]>("Installed");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string>();
  const [adding, setAdding] = useState(false);
  const [source, setSource] = useState<"editor" | "upload">("editor");
  const [filename, setFilename] = useState("");
  const [markdown, setMarkdown] = useState("");
  const [convert, setConvert] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(true);
  const [available, setAvailable] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  async function reload() {
    const data = await request();
    setSkills(data.skills);
    setAvailable(true);
  }
  useEffect(() => {
    void reload().catch(error => setError(error.message)).finally(() => setBusy(false));
  }, []);

  const visible = skills.filter(skill =>
    (tab === "Installed" || skill.ownership === tab.toLowerCase()) &&
    (skill.name + " " + skill.description).toLowerCase().includes(query.trim().toLowerCase())
  );

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await request("POST",{markdown,source,...(convert ? {name,description} : {})});
      setAdding(false);
      setTab("Personal");
      setQuery("");
      setSelected(result.id);
      setNotice("Skill installed.");
      await reload();
    } catch (error) {
      setError(error instanceof Error ? error.message : "Installation failed.");
    } finally { setBusy(false); }
  }

  async function toggle(skill: Skill) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await request("PATCH",{id:skill.id,enabled:!skill.enabled});
      await reload();
      setNotice(skill.enabled ? "Skill disabled." : "Skill enabled.");
    } catch (error) {
      setError(error instanceof Error ? error.message : "Couldn't update the skill.");
    } finally { setBusy(false); }
  }

  function start() {
    setAdding(true);
    setSource("editor");
    setFilename("");
    setMarkdown("");
    setName("");
    setDescription("");
    setConvert(false);
    setError("");
    setNotice("");
  }

  return <main className="min-h-screen bg-zinc-950 text-zinc-100">
    <div className="mx-auto grid max-w-6xl gap-8 px-5 py-8 md:grid-cols-[12rem_minmax(0,1fr)] md:px-8">
      <aside className="space-y-5">
        <a href="/app" className="text-sm text-zinc-400 hover:text-white">← Back to Orba Chat</a>
        <div className="flex items-center gap-2 font-semibold"><Settings size={17} /> Settings</div>
        <nav aria-label="Settings">
          <a href="/app/settings/skills" aria-current="page" className="flex items-center gap-2 rounded-lg bg-zinc-800 p-2 text-sm"><BookOpen size={16}/> Skills</a>
          <a href="/app/settings/agents" className="mt-1 block rounded-lg p-2 text-sm text-zinc-400 hover:bg-zinc-800 hover:text-white">Agents</a>
        </nav>
      </aside>

      <section className="min-w-0">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div><h1 className="text-3xl font-semibold">Skills</h1><p className="mt-2 text-sm text-zinc-400">Install and manage reusable instructions for Orba.</p></div>
          <button type="button" className="flex items-center gap-2 rounded-lg bg-violet-300 px-4 py-2 text-sm font-semibold text-zinc-950 disabled:opacity-50" onClick={start} disabled={!available || busy}><Plus size={16}/> Add Skill</button>
        </div>

        {adding && <form onSubmit={save} className="mt-6 grid gap-4 rounded-xl border border-zinc-800 p-4">
          <h2 className="font-semibold">Add a personal skill</h2>
          <label className="flex flex-wrap items-center gap-2 text-sm"><Upload size={15}/> Upload SKILL.md or another Markdown file
            <input type="file" accept=".md,text/markdown" className="basis-full text-zinc-300" onChange={async event => {
              const file = event.target.files?.[0];
              if (!file) return;
              setError("");
              if (!/\.md$/i.test(file.name) || file.size > 64 * 1024) {
                setError("Choose a Markdown file up to 64 KiB.");
                return;
              }
              try {
                const text = new TextDecoder("utf-8",{fatal:true}).decode(await file.arrayBuffer());
                setFilename(file.name);
                setSource("upload");
                setConvert(!/^(?:\uFEFF)?---[ \t]*\r?\n/.test(text));
                setMarkdown(text);
              } catch { setError("The file must contain valid UTF-8 Markdown."); }
            }}/>
          </label>
          {filename && <p className="text-sm text-zinc-400">{filename}</p>}
          <label className="text-sm">Skill Markdown
            <textarea required value={markdown} rows={8} onChange={event => setMarkdown(event.target.value)} className={field + " mt-2 font-mono"} placeholder={"---\nname: my-skill\ndescription: When Orba should use this skill\n---\n\nSkill instructions"}/>
          </label>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={convert} onChange={event => setConvert(event.target.checked)}/> Convert plain Markdown to a skill</label>
          {convert && <div className="grid gap-3 md:grid-cols-2">
            <label className="text-sm">Skill name<input required value={name} onChange={event => setName(event.target.value)} placeholder="my-skill" className={field + " mt-2"}/></label>
            <label className="text-sm">Description<input required value={description} onChange={event => setDescription(event.target.value)} className={field + " mt-2"}/></label>
          </div>}
          <div className="flex gap-2"><button className={button} disabled={busy}>Install skill</button><button type="button" className={button} onClick={() => setAdding(false)}>Cancel</button></div>
        </form>}

        {notice && <p role="status" className="mt-4 text-sm text-emerald-300">{notice}</p>}
        {error && <p role="alert" className="mt-4 text-sm text-rose-300">{error}</p>}
        <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-b border-zinc-800 pb-3">
          <div aria-label="Skill categories" className="flex gap-1">{tabs.map(item =>
            <button type="button" key={item} aria-pressed={tab===item} onClick={() => setTab(item)} className={"rounded-lg px-3 py-2 text-sm " + (tab===item ? "bg-zinc-800 text-white" : "text-zinc-400 hover:text-white")}>{item}</button>
          )}</div>
          <label className="flex items-center gap-2"><Search size={16} aria-hidden="true"/><input aria-label="Search skills" placeholder="Search skills" className={field} value={query} onChange={event => setQuery(event.target.value)}/></label>
        </div>
        {busy && !available && <p role="status" className="mt-5 text-sm text-zinc-400">Loading skills…</p>}
        {available && !visible.length && <p className="mt-5 text-sm text-zinc-400">{query ? "No skills match your search." : tab==="System" ? "No system skills are in this registry." : "No skills installed yet."}</p>}
        <ul className="mt-4 space-y-3">
          {visible.map(skill => <li key={skill.id} className="rounded-xl border border-zinc-800 p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0"><h2 className="break-words font-semibold">{skill.name}</h2><p className="mt-1 break-words text-sm text-zinc-400">{skill.description}</p><p className="mt-2 text-xs text-zinc-400">{skill.ownership === "system" ? "System" : "Personal"} · Version {skill.version} · {skill.enabled ? "Enabled" : "Disabled"}{skill.license && " · " + skill.license}</p></div>
              <div className="flex gap-2">
                <button type="button" className={button} aria-expanded={selected===skill.id} onClick={() => setSelected(selected===skill.id ? undefined : skill.id)}>View instructions</button>
                {skill.ownership === "personal" && <button type="button" className={button} disabled={busy} onClick={() => void toggle(skill)}>{skill.enabled ? "Disable" : "Enable"}<span className="sr-only"> {skill.name}</span></button>}
              </div>
            </div>
            {selected===skill.id && <pre className="mt-4 max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-black p-3 text-xs text-zinc-300">{skill.markdown}</pre>}
          </li>)}
        </ul>
      </section>
    </div>
  </main>;
}
