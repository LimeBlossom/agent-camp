// core.fsmonitor names a program that git runs on any index read (status, diff, ls-files). Agents can write some repo
// configs, and Camp's own git runs outside their host fence, so an agent could have Camp run its script. Config from
// the environment outranks every repo config, and every child inherits it, so this covers all of Camp's git calls.
export function disableFsmonitor(env: NodeJS.ProcessEnv): void {
  const count = Number(env.GIT_CONFIG_COUNT) || 0;
  let value: string | undefined;
  for (let i = 0; i < count; i++) if (env[`GIT_CONFIG_KEY_${i}`]?.toLowerCase() === 'core.fsmonitor') value = env[`GIT_CONFIG_VALUE_${i}`];
  if (value === 'false') return;
  env[`GIT_CONFIG_KEY_${count}`] = 'core.fsmonitor';
  env[`GIT_CONFIG_VALUE_${count}`] = 'false';
  env.GIT_CONFIG_COUNT = String(count + 1);
}

disableFsmonitor(process.env);
