/** Which projects a pool worker takes, config.json `poolAssignment.workers.<id>.projects`: a list is a specialist that takes
 *  only those; {"except": [...]} is a general worker that takes every project in projects.json but those, new ones included. */
export type WorkerProjects = readonly string[] | { readonly except: readonly string[] };

const names = (v: unknown): v is string[] => Array.isArray(v) && v.every((p) => typeof p === 'string' && !!p.trim());

export function isWorkerProjects(v: unknown): v is WorkerProjects {
  if (Array.isArray(v)) return names(v);
  // Any other key is refused, so a misspelled "except" never reads as "exclude nothing".
  return !!v && typeof v === 'object' && Object.keys(v).join() === 'except' && names((v as { except: unknown }).except);
}

/** The one test of a worker's projects. A bad value takes nothing. */
export function takesProject(projects: WorkerProjects | undefined, project: string): boolean {
  if (!isWorkerProjects(projects)) return false;
  return 'except' in projects ? !projects.except.includes(project) : projects.includes(project);
}

export function copyProjects(projects: WorkerProjects): string[] | { except: string[] } {
  return 'except' in projects ? { except: [...projects.except] } : [...projects];
}
