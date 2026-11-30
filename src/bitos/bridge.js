export function newKey() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function invoke(name, args = {}) {
  return new Promise((resolve, reject) => {
    const id = newKey();
    const { port1, port2 } = new MessageChannel();
    const timer = setTimeout(() => {
      port1.close();
      reject(new Error('BITOS_TIMEOUT'));
    }, 45000);
    const close = () => {
      clearTimeout(timer);
      port1.close();
    };
    port1.onmessage = ({ data }) => {
      if (data?.type !== 'lattice:result' || data.id !== id || !Number.isInteger(data.status)) return;
      const { status, body, actions } = data;
      close();
      if (status >= 200 && status < 300) resolve({ body, actions });
      else reject(Object.assign(new Error(body?.code ?? 'REQUEST_FAILED'), { status, currentRevision: body?.currentRevision }));
    };
    port1.onmessageerror = () => {
      close();
      reject(new Error('INVALID_BITOS_RESPONSE'));
    };
    try {
      window.parent.postMessage({ type: 'lattice:tool', id, name: `slides_${name}`, arguments: args }, '*', [port2]);
    } catch (error) {
      close();
      port2.close();
      reject(error);
    }
  });
}

export async function readArtifact(reference) {
  const parts = [];
  let offset = 0;
  let info;
  do {
    const { body: { artifact } } = await invoke('get_artifact', { ...reference, mode: 'chunk', offset });
    info ??= artifact;
    const { chunk } = artifact;
    if (artifact.sha256 !== info.sha256 || artifact.byteLength !== info.byteLength ||
        chunk.offset !== offset || chunk.totalByteLength !== info.byteLength) throw new Error('INVALID_ARTIFACT');
    const bytes = Uint8Array.from(atob(chunk.base64), byte => byte.charCodeAt(0));
    if (bytes.byteLength !== chunk.byteLength || offset + bytes.byteLength > info.byteLength ||
        chunk.eof !== (offset + bytes.byteLength === info.byteLength) || (!bytes.byteLength && !chunk.eof)) throw new Error('INVALID_ARTIFACT');
    parts.push(bytes);
    offset += bytes.byteLength;
  } while (offset < info.byteLength);
  return { blob: new Blob(parts, { type: info.mimeType }), fileName: info.fileName };
}
