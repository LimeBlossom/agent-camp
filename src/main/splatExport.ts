/**
 * Card camp-gpu-splat-exports: a SplatSprites strip export on the graphics card. Agent jails have no graphics
 * device, so Chrome draws there in software (33 minutes a clip against 77 seconds). A request_job of kind "splat"
 * names a monster script and its clips, never a command: Camp builds the argv and runs it in its own sandbox with the
 * card. Chrome is headless, so the run gets no display at all. Each clip is one step, recorded once its strip is
 * installed, so a stopped export continues with the clips left. jobRunner.ts owns the queue and the report.
 */

import { spawn } from './childProcess';
import { closeSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { hiddenHomeDirs } from './agentJail';
import { campTempDir } from './campTempDir';
import { removeTreeSync } from './removeTree';
import { GPU_NODES, resolveProjectInWorkspace } from './unityBroker';
import { bwrapArgv } from './unityLaunch';
import { openAppend, readPlain, writeFresh } from './workerFiles';

const BWRAP = '/usr/bin/bwrap';
const TOOL_DIR = join('Tools', 'SplatSprites');
const STRIPS_DIR = join('Assets', 'StreamingAssets', 'FeltGoblins');
const SCRIPT = /^tools\/(?!test_)[A-Za-z0-9_]+\.py$/;
/** A clip, a pose, or pose/clip, as the monster scripts take them. */
const CLIP = /^[A-Za-z0-9][A-Za-z0-9_-]*(\/[A-Za-z0-9][A-Za-z0-9_-]*)?$/;
const USES_EXPORTER = /^\s*(?:import|from)\s+export\b/m;
/** Takes clip names after the output and game folders. Some monster scripts draw every clip whatever they are asked for. */
const READS_CLIPS = /\bargv\[(?:3|[12]:)/;
/** The goblin exporter itself takes a subcommand; only its one-animation export is offered. */
const GOBLIN_EXPORTER = 'tools/export.py';
/** What a clip's picture is made from; the rest of the tool folder is output. */
const INPUTS = ['render.sh', 'serve.py', 'tools', 'engine', 'models', 'concepts'];
const NOT_INPUTS = new Set(['__pycache__', 'points', '.cache', 'out']);
const PROGRESS_FILE = 'splat-progress.json';
/** Camp's environment holds keys; the run gets only what bash, python, node and Chrome need to start. */
const PASSED_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL'];

export interface SplatAgent { cwd: string; extraDirs: string[] }

export interface SplatDeps {
  agent(agentId: string): SplatAgent | null;
  /** Why no export may start now (the Unity broker's memory gate), or null. */
  busyReason(): string | null;
  scope?(unit: string, file: string, args: string[]): { file: string; args: string[] };
  /** Test seams. */
  bwrap?: string;
  gpuNodes?: string[];
}

export interface SplatPlan { project: string; tool: string; script: string; clips: string[] }
type Planned = { ok: true; value: SplatPlan } | { ok: false; reason: string };

/** Checks a request's spec. What comes back names one exporting script of the agent's own worktree and its clips. */
export function planSplat(spec: unknown, agent: SplatAgent): Planned {
  const no = (reason: string): Planned => ({ ok: false, reason });
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return no('kind splat needs "spec": {script, clips, project}');
  const { script, clips, project } = spec as Record<string, unknown>;
  if (typeof script !== 'string' || !SCRIPT.test(script)) return no('"script" must be an export script of Tools/SplatSprites, as tools/<name>.py');
  if (clips !== undefined && (!Array.isArray(clips) || !clips.length || !clips.every((c) => typeof c === 'string' && CLIP.test(c)))) {
    return no('"clips" must be a non-empty list of clip names');
  }
  const at = resolveProjectInWorkspace(project ?? agent.cwd, agent.cwd, agent.extraDirs);
  if (!at.ok) return no(at.reason);
  const tool = join(at.value, TOOL_DIR);
  const path = join(tool, script);
  try {
    if (realpathSync(dirname(path)) !== dirname(path) || !lstatSync(path).isFile()) return no(path + ' is not a regular file of this worktree');
    const source = script === GOBLIN_EXPORTER ? null : readPlain(path);
    if (source !== null && !USES_EXPORTER.test(source)) return no(script + ' does not import export, so it exports no strips');
    if (source !== null && !READS_CLIPS.test(source)) {
      return no(script + ' takes no clip names, so a stopped export would start over; make it export only the clips in sys.argv[3]');
    }
  } catch { return no(path + ' does not exist'); }
  // Each clip is a step that can be skipped once done; a run of "all of them" could only start over.
  if (!clips) return no('"clips" must name every clip to export');
  return { ok: true, value: { project: at.value, tool, script, clips: [...new Set(clips as string[])] } };
}

interface Strip { pose: string; clip: string; files: string }
type Progress = Record<string, Record<string, { inputs: string; strips: Strip[] }>>;

function namesIn(dir: string): string[] {
  try { return readdirSync(dir).sort(); } catch { return []; }
}

/** One string that changes when any input of the export does: path, size and write time of every file. */
function inputsDigest(tool: string): string {
  const hash = createHash('sha256');
  const walk = (rel: string): void => {
    let st: ReturnType<typeof lstatSync>;
    try { st = lstatSync(join(tool, rel)); } catch { return; }
    if (!st.isDirectory()) { hash.update([rel, st.size, st.mtimeMs].join(':') + '\n'); return; }
    for (const name of namesIn(join(tool, rel))) if (!NOT_INPUTS.has(name)) walk(join(rel, name));
  };
  INPUTS.forEach(walk);
  return hash.digest('hex');
}

/** Every installed strip by pose/clip, with the size and write time of its images. */
function installedStrips(project: string): Map<string, Strip> {
  const root = join(project, STRIPS_DIR);
  const out = new Map<string, Strip>();
  for (const pose of namesIn(root)) {
    for (const clip of namesIn(join(root, pose))) {
      const dir = join(root, pose, clip);
      const files = namesIn(dir).filter((f) => f.endsWith('.png')).flatMap((f) => {
        try { const st = statSync(join(dir, f)); return [[f, st.size, st.mtimeMs].join(':')]; } catch { return []; }
      });
      if (files.length) out.set(pose + '/' + clip, { pose, clip, files: files.join(' ') });
    }
  }
  return out;
}

function hasEntry(project: string, s: Strip): boolean {
  try {
    const { entries } = JSON.parse(readPlain(join(project, STRIPS_DIR, 'unity.json'))) as { entries: Array<{ pose: string; anim: string }> };
    return entries.some((e) => e.pose === s.pose && e.anim === s.clip);
  } catch { return false; }
}

const names = (clip: string, s: Strip): boolean => clip === s.clip || clip === s.pose || clip === s.pose + '/' + s.clip;

function readProgress(file: string): Progress {
  try {
    const v: unknown = JSON.parse(readPlain(file));
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Progress : {};
  } catch { return {}; }
}

/** Written whole, then moved into place, so a stop never leaves half a record. Worktrees that are gone drop out. */
function writeProgress(file: string, progress: Progress): void {
  const live = Object.fromEntries(Object.entries(progress).filter(([key]) => existsSync(key.split('|')[0])));
  writeFresh(file + '.tmp', JSON.stringify(live, null, 1) + '\n');
  renameSync(file + '.tmp', file);
}

/** The sandbox argv of one step: the graphics card, this worktree and the run's own folder; no network, no /run
 *  (session bus, Wayland and sound sockets), no X socket. */
export function splatArgv(plan: SplatPlan, clip: string, runDir: string, gpuNodes: string[]): string[] {
  const out = join(plan.tool, 'out', 'splat-frames');
  return bwrapArgv({
    project: plan.project,
    resultsDir: runDir,
    userDirs: [],
    gpuNodes,
    x11Socket: null,
    unshareNet: true,
    audioDirs: ['/run'],
    hiddenDirs: hiddenHomeDirs(homedir()),
    // A browser left warm by a render in the agent's jail locks the profile in .cache; this run has its own.
    overlays: [{ src: runDir, dst: join(plan.tool, '.cache') }],
    command: ['python3', '-u', join(plan.tool, plan.script), ...(plan.script === GOBLIN_EXPORTER ? ['anim'] : []), out, plan.project, clip]
  });
}

export interface SplatOutcome { ok: boolean; exitCode: number | null; reason?: string }

export interface SplatRun {
  /** Null when Camp stopped the run: the request stays claimed and the next start continues it. */
  done: Promise<SplatOutcome | null>;
  stop(): void;
}

export function startSplatExport(o: {
  spec: unknown; agentId: string; resultsRoot: string; logPath: string; unit: string; timeoutMs: number; killGraceMs: number;
  deps: SplatDeps; killScope?(unit: string): void;
}): SplatRun {
  let stopped = false;
  let timedOut = false;
  let kill: (sig: NodeJS.Signals) => void = () => {};

  const step = (plan: SplatPlan, clip: string, runDir: string, gpu: string[]): Promise<{ code: number | null; error?: string }> => new Promise((resolve) => {
    const args = splatArgv(plan, clip, runDir, gpu);
    const file = o.deps.bwrap ?? BWRAP;
    const run = o.deps.scope?.(o.unit, file, args) ?? { file, args };
    // systemd-run reaches the user manager through the last two; /run is covered inside the sandbox.
    const passed = [...PASSED_ENV, 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'];
    const env = Object.fromEntries(passed.flatMap((k) => (process.env[k] === undefined ? [] : [[k, process.env[k] as string]])));
    const fd = openAppend(o.logPath);
    try {
      const child = spawn(run.file, run.args, { cwd: plan.tool, env, detached: true, stdio: ['ignore', fd, fd] });
      kill = (sig) => {
        try { if (child.pid) process.kill(-child.pid, sig); } catch { /* gone */ }
        if (sig === 'SIGKILL') o.killScope?.(o.unit);
      };
      child.once('error', (e) => resolve({ code: null, error: e.message }));
      child.once('exit', (code) => { kill('SIGKILL'); kill = () => {}; resolve({ code }); });
    } catch (e) {
      resolve({ code: null, error: String(e) });
    } finally { closeSync(fd); }
  });

  const run = async (): Promise<SplatOutcome | null> => {
    const fail = (reason: string, exitCode: number | null = null): SplatOutcome => ({ ok: false, exitCode, reason });
    const agent = o.deps.agent(o.agentId);
    if (!agent) return fail('this agent has no workspace');
    const planned = planSplat(o.spec, agent);
    if (!planned.ok) return fail(planned.reason);
    const plan = planned.value;
    const gpu = (o.deps.gpuNodes ?? GPU_NODES).filter((d) => existsSync(d));
    if (!gpu.length) return fail('this machine shows no graphics device; the export was not drawn in software instead');

    const progressFile = join(o.resultsRoot, PROGRESS_FILE);
    const key = [plan.project, plan.script].join('|');
    const finished = (clip: string, inputs: string, now: Map<string, Strip>): boolean => {
      const was = readProgress(progressFile)[key]?.[clip];
      return !!was && was.inputs === inputs && was.strips.length > 0
        && was.strips.every((s) => now.get(s.pose + '/' + s.clip)?.files === s.files && hasEntry(plan.project, s));
    };
    const steps = plan.clips;
    let kept = 0;
    let drawn = 0;
    const tally = (): string => (kept + drawn) + ' of ' + steps.length + ' clips exported' + (kept ? ' (' + kept + ' already done)' : '');
    const halt = (why: string, code: number | null = null): SplatOutcome => fail(why + '; ' + tally() + ', and the same request continues with the rest', code);

    for (const clip of steps) {
      if (stopped) return null;
      if (timedOut) return halt('timed out after ' + o.timeoutMs / 1000 + 's');
      // Checked again for every clip: the agent can swap its worktree for a link while the clip before it runs.
      const now = planSplat(o.spec, agent);
      if (!now.ok) return halt(now.reason);
      if (now.value.project !== plan.project) return halt('project ' + plan.project + ' changed after it was checked');
      const inputs = inputsDigest(plan.tool);
      const before = installedStrips(plan.project);
      if (finished(clip, inputs, before)) { kept++; continue; }
      const installed = [...before.values()];
      if (installed.some((s) => s.pose === clip) && !installed.some((s) => s.clip === clip)) {
        return halt('"' + clip + '" is a whole pose, which a stop would start over; name its clips as ' + clip + '/<clip>');
      }
      mkdirSync(join(plan.tool, '.cache'), { recursive: true });
      // Camp's own folder, never one under the agent's: it is bound writable and then deleted. The real path, since
      // bwrap cannot make a target's parents through a symlink.
      const runDir = realpathSync(campTempDir('splat-browser'));
      let r: Awaited<ReturnType<typeof step>>;
      try { r = await step(plan, clip, runDir, gpu); } finally { removeTreeSync(runDir); }
      if (stopped) return null;
      const what = 'clip "' + clip + '"';
      if (timedOut) return halt('timed out after ' + o.timeoutMs / 1000 + 's during ' + what);
      if (r.error) return halt('could not start ' + what + ' (' + r.error + ')');
      if (r.code !== 0) return halt(what + ' exited with code ' + r.code, r.code);
      const after = installedStrips(plan.project);
      const mine = [...after].filter(([id, s]) => before.get(id)?.files !== s.files && names(clip, s)).map(([, s]) => s);
      if (!mine.length) return halt(plan.script + ' ended cleanly but installed no strip for ' + what, r.code);
      drawn++;
      const progress = readProgress(progressFile);
      progress[key] = { ...progress[key], [clip]: { inputs, strips: mine } };
      writeProgress(progressFile, progress);
    }
    return { ok: true, exitCode: 0, reason: tally() };
  };

  let hard: NodeJS.Timeout | undefined;
  const timer = setTimeout(() => {
    timedOut = true;
    kill('SIGTERM');
    hard = setTimeout(() => kill('SIGKILL'), o.killGraceMs);
  }, o.timeoutMs);
  const done = run().catch((e): SplatOutcome => ({ ok: false, exitCode: null, reason: String(e) }))
    .finally(() => { clearTimeout(timer); if (hard) clearTimeout(hard); });
  return { done, stop: () => { stopped = true; kill('SIGKILL'); } };
}
