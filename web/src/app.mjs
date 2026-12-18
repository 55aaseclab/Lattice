const bridgeKey = new URLSearchParams(location.hash.slice(1)).get('bridgeKey');
const input = document.getElementById('document-name');
const create = document.getElementById('create');
const refresh = document.getElementById('refresh');
const status = document.getElementById('status');
const empty = document.getElementById('empty');
const list = document.getElementById('documents');

let documents = [];
let busy = false;
let pendingCreate;

function reportCreateBusy(busy) {
  if (!bridgeKey || window.parent === window) return;
  window.parent.postMessage({ type: 'bitos:app-state', bridgeKey, location: {}, busy }, location.origin);
}

function call(action, args = {}) {
  return new Promise((resolve, reject) => {
    if (!bridgeKey || window.parent === window) {
      reject(new Error('请从 BitOS 的万能应用打开 Lattice。'));
      return;
    }
    const { port1, port2 } = new MessageChannel();
    function finish() {
      clearTimeout(timeout);
      port1.close();
    }
    const timeout = setTimeout(() => {
      finish();
      reject(new Error('连接超时，请重试。'));
    }, 45000);
    port1.onmessage = ({ data }) => {
      finish();
      if (data?.ok === true) resolve(data.result);
      else reject(new Error(typeof data?.error === 'string' ? data.error : '操作失败，请重试。'));
    };
    port1.onmessageerror = () => {
      finish();
      reject(new Error('暂时无法读取 BitOS 的响应。'));
    };
    try {
      window.parent.postMessage({ type: 'bitos:app-documents', bridgeKey, action, ...args }, location.origin, [port2]);
    } catch (error) {
      finish();
      port2.close();
      reject(error);
    }
  });
}

function setBusy(value) {
  busy = value;
  for (const control of [input, create, refresh, ...list.querySelectorAll('button')]) control.disabled = value;
}

async function run(message, action) {
  if (busy) return;
  setBusy(true);
  status.removeAttribute('data-error');
  status.textContent = message;
  try {
    await action();
    status.textContent = '';
  } catch (error) {
    status.setAttribute('data-error', '');
    status.textContent = error instanceof Error ? error.message : '操作失败，请重试。';
  } finally {
    setBusy(false);
  }
}

function renderDocuments() {
  list.replaceChildren(...documents.map(({ id, name }) => {
    const item = document.createElement('li');
    const open = document.createElement('button');
    open.type = 'button';
    open.textContent = name;
    open.setAttribute('aria-label', '打开 ' + name);
    open.disabled = busy;
    open.addEventListener('click', () => void run('正在打开文稿…', () => call('open', { fileId: id })));
    item.append(open);
    return item;
  }));
  empty.hidden = documents.length !== 0;
}

function loadDocuments() {
  return run('正在读取文稿…', async () => {
    documents = await call('list');
    renderDocuments();
  });
}

function createDocument() {
  const name = input.value.trim();
  if (!name) {
    input.value = '';
    input.reportValidity();
    return;
  }
  void run('正在新建文稿…', async () => {
    if (pendingCreate?.name !== name) {
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      const idempotencyKey = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
      pendingCreate = { name, idempotencyKey };
    }
    reportCreateBusy(true);
    const result = await call('create', pendingCreate).finally(() => reportCreateBusy(false));
    const id = result.id ?? result.fileId;
    pendingCreate = undefined;
    input.value = '';
    documents = [{ id, name: result.name }, ...documents.filter(entry => entry.id !== id)];
    renderDocuments();
    await call('open', { fileId: id });
  });
}

create.addEventListener('click', createDocument);
input.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.isComposing) createDocument();
});
refresh.addEventListener('click', () => void loadDocuments());
void loadDocuments();
