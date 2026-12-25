/** Process claim (test/process-claims.test.cjs): what one finish_card call does (finishCard in workerTools.ts). A leaf file, because
 *  taskPatch.ts states it and workerTools.ts imports taskPatch.ts through harnessFfMerge.ts: a cycle there stops Camp booting. */
export const FINISH_CARD_CLAIM = 'it commits the paths you name (or refuses with the dirty files), writes the brief, sends your done and files the card\'s inbox notices';
