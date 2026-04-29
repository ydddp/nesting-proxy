export function authHeaders(token) {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export function mergeHeaders(...headersList) {
  const merged = {};
  for (const headers of headersList) {
    if (!headers) continue;
    for (const [key, value] of Object.entries(headers)) {
      if (value !== undefined) merged[key] = value;
    }
  }
  return Object.keys(merged).length ? merged : undefined;
}
