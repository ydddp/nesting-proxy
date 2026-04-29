export function workerBaseUrl(workerUrl) {
  return workerUrl.replace(/\/proxy\/?$/, '').replace(/\/+$/, '');
}

export function proxyEndpoint(workerUrl) {
  return `${workerBaseUrl(workerUrl)}/proxy`;
}
