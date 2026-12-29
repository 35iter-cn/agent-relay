import type { RelayConfig } from "../../application/contracts/config.ts";

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type RunCommand = (args: string[]) => Promise<CommandResult>;

export interface ServiceStatus {
  kind: string;
  installed: boolean;
  active: boolean;
  legacy?: string[];
}

export interface ServiceAction {
  ok: boolean;
  error?: string;
  boot?: boolean;
  user?: string;
  startup?: string;
  legacy?: string[];
  shell?: string | null;
  path?: string;
}

export interface ServiceAdapter {
  kind: string;
  status(): Promise<ServiceStatus>;
  start(): Promise<ServiceAction>;
  stop(): Promise<ServiceAction>;
  install(): Promise<ServiceAction>;
  refresh?(): Promise<ServiceAction>;
  uninstall(): Promise<ServiceAction>;
}

export interface ServiceDeps {
  platform?: string;
  home?: string;
  agentDir?: string;
  plistPath?: string;
  systemDir?: string;
  systemPlistPath?: string;
  uid?: number;
  env?: NodeJS.ProcessEnv;
  user?: string;
  userInfo?: () => { username: string };
  selfCommand?: () => [string, string];
  run?: RunCommand;
  exists?: (path: string) => boolean;
  write?: (file: string, data: string | Uint8Array) => unknown;
  mkdir?: (dir: string, opts?: { recursive?: boolean }) => unknown;
  remove?: (path: string, opts?: { force?: boolean }) => unknown;
  read?: (file: string, encoding?: BufferEncoding) => string;
  readdir?: (dir: string) => string[];
  unitDir?: string;
  unitPath?: string;
  hasSystemd?: () => boolean;
  loginShell?: unknown;
  elevated?: boolean | (() => boolean | Promise<boolean>);
  xmlPath?: string;
  wrapperPath?: string;
  spawn?: typeof import("node:child_process").spawn;
}

export type ServiceConfig = Pick<RelayConfig, "home" | "configDir">;
