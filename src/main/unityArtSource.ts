/**
 * Which Unity runs must wait on gitignored art they share. Clone runs never wait for each other: each writes to a layer
 * of its own (unityPrivateAssets.ts). A run on the source writes it in place under those layers, so clone<->source
 * waits in both directions, and so does a clone while a Unity outside the broker has the source open.
 */
import { disk } from './unityBrokerOs';

export class ArtSourceHolds {
  /** Real project path → the gitignored-asset source its run's art layer reads. Several runs may read one source. */
  private readonly reading = new Map<string, string>();
  /** Request file → the project it wants, while clone runs reading that project's art keep it waiting. */
  private readonly waiters = new Map<string, string>();

  /** `running`: real project path → the run holding it. `openOutside`: why a Unity already has this project open, or null. */
  constructor(private readonly running: ReadonlyMap<string, string>, private readonly openOutside: (project: string) => string | null) {}

  started(project: string, source: string): void { this.reading.set(project, source); }

  ended(project: string): void { this.reading.delete(project); }

  /** The run whose art layer reads this project's gitignored files, or null. */
  private reader(source: string): string | null {
    for (const [project, read] of this.reading) if (read === source) return this.running.get(project) ?? project;
    return null;
  }

  /** Why this run must wait on the files it shares with others, or null. */
  busyReason(project: string, source: string | null): string | null {
    const onProject = this.reader(project);
    if (onProject) return `broker run ${onProject} mounts gitignored assets from ${project}`;
    if (!source) return null;
    const onSource = this.running.get(source);
    if (onSource) return `broker run ${onSource} holds ${source}`;
    // The run reads the source's files in place, so an editor open on it (Lime's own) would change them under the run.
    const editor = this.openOutside(source);
    return editor ? `gitignored asset source ${source} is in use: ${editor}` : null;
  }

  /** Keeps whether this request now waits for clone runs reading its project's art. */
  noteWait(requestFile: string, project: string): void {
    if (this.reader(project)) this.waiters.set(requestFile, project); else this.waiters.delete(requestFile);
  }

  /** Why an agent's clone run must not join the ones reading this source, or null: a run on the source is queued, and
   *  clone runs that keep overlapping would hold it off for good. Nobody waits once no run reads the source. */
  wantedReason(source: string | null): string | null {
    const reader = source && this.reader(source);
    if (!reader) return null;
    for (const [file, wanted] of this.waiters) {
      if (!disk.existsSync(file)) this.waiters.delete(file);
      else if (wanted === source) return `a run on ${source} is queued and starts when broker run ${reader} and any other reading its art end`;
    }
    return null;
  }
}
