import { oldValueReport } from './oldValueCli';
import { oldValuePlaces } from './oldValuePlaces';

// The hive-old-value script. It runs under ELECTRON_RUN_AS_NODE, so nothing here or in what it imports may load electron.
// The first two arguments are the harness home and Camp's data folder. It reads only.

const USAGE = 'usage: hive-old-value <old value>...   (--help says what it reads and its exit codes)';
const HELP = [
  'usage: hive-old-value <old value>...',
  'Lists where an old name, path or value is still in use, with file and line. It changes nothing and takes about a minute.',
  'It reads the repos, the hive, scratch, ~/.claude, the theme packs and the vault, and names the places it read and what it did not.',
  'Exit 0: nothing found in the places read, which does not prove that nothing is left.',
  'Exit 1: uses found.',
  'Exit 2: nothing found, and a place could not be read or did not finish.'
].join('\n');
const FAILED = 2;

async function main(argv: readonly string[]): Promise<number> {
  const [harnessHome, userData, ...values] = argv;
  if (harnessHome && userData && values.length === 1 && values[0] === '--help') { process.stdout.write(HELP + '\n'); return 0; }
  if (!harnessHome || !userData || !values.length || values.some((v) => !v || v.startsWith('--'))) { process.stderr.write(USAGE + '\n'); return FAILED; }
  const { code, text } = await oldValueReport(oldValuePlaces(harnessHome, userData), values);
  process.stdout.write(text);
  return code;
}

main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => {
  process.stderr.write(`hive-old-value: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exitCode = FAILED;
});
