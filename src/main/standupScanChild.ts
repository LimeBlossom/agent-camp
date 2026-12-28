import { scanForStandup, type StandupScanInput } from './standupScan';

// The standup scan's process (card 2421). Camp forks it with ELECTRON_RUN_AS_NODE, so nothing
// here or in what it imports may load electron. Input is argv[2] as JSON; log rows, progress and
// the result go back over the ipc channel.
const input = JSON.parse(process.argv[2] ?? '{}') as StandupScanInput;
scanForStandup(input, (row) => { process.send?.({ type: 'log', row }); }, (progress) => { process.send?.({ type: 'progress', progress }); })
  .then((result) => { process.send?.({ type: 'result', result }, () => process.exit(0)); })
  .catch((e) => { console.error('[standup-scan]', e); process.exit(1); });
