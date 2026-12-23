/** Workers sit next to the bundled host in a build, and in `workers/` when run from source. */
export function workerUrl(
  name:
    | 'endpoint-worker'
    | 'storage-worker'
    | 'report-worker'
    | 'exec-worker'
    | 'pipeline-worker'
    | 'line-worker'
    | 'load-worker',
): URL {
  return import.meta.url.endsWith('.ts')
    ? new URL(`./workers/${name}.ts`, import.meta.url)
    : new URL(`../${name}.js`, chunkBase());
}

/** The bundler may move this module into `chunks/`, so the base is worked out from the path. */
function chunkBase(): string {
  return import.meta.url.includes('/chunks/') ? import.meta.url : import.meta.url.replace(/\/[^/]*$/, '/chunks/x.js');
}
