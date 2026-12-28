import { EventEmitter } from "node:events";

export interface AgentStatusSnapshot {
  context: { label: string; phase: string; source: string; at: string } | null;
  activity: { label: string; tool?: string; source: string; at: string } | null;
  history: { at: string; label: string; kind: "context" | "activity"; source: string }[];
  updatedAt: string | null;
}

export type UpdateRuntimeStatus =
  | "idle"
  | "available"
  | "waiting_idle"
  | "checking"
  | "building"
  | "ready_to_apply"
  | "restarting"
  | "applied"
  | "failed";

export type BusEvent =
  | { type: "agent.status"; status: AgentStatusSnapshot; agentId?: string; agentLabel?: string; projectId?: string }
  | { type: "file.changed"; path: string; version?: string; source: "agent" | "ui" | "external"; projectId?: string }
  | {
      type: "task.started" | "task.output" | "task.done"; jobId: string; task?: string; chunk?: string; exitCode?: number | null;
      agentId?: string; agentLabel?: string; projectId?: string;
    }
  | {
      type: "approval.requested"; id: string; tool: string; detail: string; requesterPrincipal?: string; fingerprint?: string; epoch?: number; expiresAt?: string;
      requesterLabel?: string; projectId?: string; projectName?: string;
    }
  | { type: "approval.resolved"; id: string; decision: string }
  | { type: "activity"; entry: unknown }
  | { type: "tunnel.status"; status: string; url?: string }
  | { type: "checkpoint.created"; id: string }
  | { type: "workplan.updated"; projectId: string; status: string | null; agentId?: string }
  | { type: "agents.updated"; agents: unknown[] }
  | { type: "projects.updated"; projects?: unknown[] }
  | { type: "mcp.updated"; server?: string }
  | { type: "killswitch"; on: boolean }
  | { type: "update.status"; status: UpdateRuntimeStatus; detail?: string; state?: unknown };

export class EventBus extends EventEmitter {
  emitEvent(e: BusEvent) {
    this.emit("event", e);
  }
  subscribe(fn: (e: BusEvent) => void) {
    this.on("event", fn);
    return () => this.off("event", fn);
  }
}
