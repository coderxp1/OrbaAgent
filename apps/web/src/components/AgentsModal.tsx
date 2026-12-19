"use client";

import { BookOpen, Bot, Check, Code, Rocket, ShieldCheck, X } from "lucide-react";
import { useState } from "react";
import { listNativeAgents } from "../lib/agent-catalog";

const icons = { Engineering: Code, Review: ShieldCheck, Infrastructure: Rocket, Research: BookOpen };

interface AgentsModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSelectAgent: (agentName: string) => void;
}

export function AgentsModal({ isOpen, onClose, onSelectAgent }: AgentsModalProps) {
  const [query, setQuery] = useState("");
  if (!isOpen) return null;
  const agents = listNativeAgents(query);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-xs p-4 animate-in fade-in duration-150">
      <div className="relative w-full max-w-xl rounded-2xl border border-[#27272a] bg-[#161616] p-6 shadow-2xl">
        <div className="flex items-center justify-between pb-4 border-b border-[#27272a]">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-amber-500/10 border border-amber-500/30 flex items-center justify-center text-amber-400">
              <Bot className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-sm font-bold text-white">Orba Workforce Roster</h2>
              <p className="text-[11px] text-zinc-400">
                Choose a specialist for your next Chat request
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            type="button"
            className="rounded-lg p-1 text-zinc-400 hover:text-white hover:bg-zinc-800 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <label className="mt-4 block text-sm text-zinc-300">
          Search agents
          <input value={query} onChange={event => setQuery(event.target.value)} className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 p-2 text-white"/>
        </label>
        <div className="py-4 flex flex-col gap-3 max-h-[60vh] overflow-y-auto">
          {agents.length === 0 && <p className="text-sm text-zinc-400">No agents match your search.</p>}
          {agents.map((agent) => {
            const Icon = icons[agent.category as keyof typeof icons] ?? Bot;
            return (
              <div
                key={agent.id}
                className="p-3.5 rounded-xl bg-[#1f1f22] border border-[#2e2e32] hover:border-zinc-500 transition-colors flex flex-col gap-2"
              >
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Icon aria-hidden className="size-5 shrink-0 text-zinc-300" />
                    <div>
                      <h4 className="text-xs font-bold text-white">{agent.name}</h4>
                      <span className="text-[10px] text-amber-400 font-mono">{agent.role}</span>
                    </div>
                  </div>
                  <button
                    onClick={() => {
                      onSelectAgent(agent.name);
                      onClose();
                    }}
                    type="button"
                    className="px-3 py-1 rounded-lg bg-zinc-800 hover:bg-white hover:text-black text-[11px] font-semibold text-zinc-200 transition-colors"
                  >
                    Use in Chat
                  </button>
                </div>

                <p className="text-[11px] text-zinc-400 leading-relaxed">{agent.description}</p>

                <div className="flex flex-wrap gap-1.5 pt-1">
                  {agent.capabilities.map((cap) => (
                    <span
                      key={cap}
                      className="px-2 py-0.5 rounded-md bg-[#28282c] text-[10px] text-zinc-300 font-mono"
                    >
                      {cap}
                    </span>
                  ))}
                </div>
              </div>
            );
          })}
        </div>

        <div className="pt-3 border-t border-[#27272a] flex justify-between items-center text-[11px] text-zinc-500">
          <span>The selected specialist is added to your Chat draft</span>
          <button
            onClick={onClose}
            type="button"
            className="px-4 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs font-medium text-white transition-colors"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
