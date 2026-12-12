/** Mail addressed to these names is the Boss's (routed to the god agent). "harness" is the orchestrator's name in
 *  dispatches; worker mail to it (a rebuild reply, a done) is the Boss's mail. One list for routing and for every
 *  done or token check that asks whether a message goes to the Boss. */
export const BOSS_MAIL_ALIASES: readonly string[] = ['human', 'god', 'boss', 'harness'];

/** True when a recipient name is a Boss alias, before the registry's god id is applied. */
export const isBossMailAlias = (to: string): boolean => BOSS_MAIL_ALIASES.includes(to);

/** True when a recipient is the Boss: a Boss alias or the registered god agent's own id. */
export const isBossMailTarget = (to: string, godId: string): boolean => isBossMailAlias(to) || to === godId;
