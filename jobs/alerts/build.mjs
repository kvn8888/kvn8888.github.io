import { build } from 'esbuild'
import { writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('./worker.ts', import.meta.url))],
  platform: 'browser',
  format: 'iife',
  globalName: 'AlertWorker',
  bundle: true,
  minify: true,
  target: 'es2019',
  write: false,
  charset: 'utf8',
})
for (const account of ['personal', 'rit']) {
  const wrappers = ['dryRun', 'pair', 'pilot', 'hourly', 'startHourly', 'stopHourly']
    .map((name) => `function ${name}(){ AlertWorker.${name}(); }`)
    .join('\n')
  await writeFile(
    `${process.argv[2]}/${account}.gs`,
    `// Private job-alert ingestion: generated from jobs/alerts. No mail URLs fetched.\nconst MAILBOX='${account}';\n${outputFiles[0].text}\n${wrappers}\n`,
  )
}
