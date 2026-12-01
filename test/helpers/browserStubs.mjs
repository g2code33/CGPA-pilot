// Minimal browser globals so a VIEW MODULE can be imported and rendered in
// Node. Nothing here pretends to be a DOM: it exists so that module-scope and
// render-scope reads (`window.matchMedia`, `localStorage.getItem`) do not throw
// before the component under test has said anything about itself.
const store = new Map();
const localStorageStub = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(String(k), String(v)),
  removeItem: (k) => store.delete(k),
  clear: () => store.clear(),
  key: () => null,
  length: 0,
};

const noop = () => {};
const matchMedia = () => ({
  matches: false,
  media: '',
  addEventListener: noop,
  removeEventListener: noop,
  addListener: noop,
  removeListener: noop,
});

/**
 * Node defines some of these itself (`navigator` since v21, as a getter-only
 * property — assigning to it throws), so every install goes through a
 * defineProperty that leaves an existing value alone.
 */
function define(name, value) {
  if (globalThis[name] !== undefined) return;
  try {
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  } catch {
    try {
      globalThis[name] = value;
    } catch {
      /* the host already owns it — fine, the views only read */
    }
  }
}

define('localStorage', localStorageStub);
define('sessionStorage', localStorageStub);

const windowStub = {
  localStorage: localStorageStub,
  sessionStorage: localStorageStub,
  matchMedia,
  addEventListener: noop,
  removeEventListener: noop,
  dispatchEvent: () => false,
  location: { href: 'https://app.test/index.html', assign: noop, replace: noop, reload: noop, origin: 'https://app.test', pathname: '/index.html' },
  navigator: { onLine: true, userAgent: 'node', serviceWorker: undefined },
  requestAnimationFrame: (cb) => setTimeout(() => cb(Date.now()), 0),
  cancelAnimationFrame: (id) => clearTimeout(id),
  scrollTo: noop,
  getComputedStyle: () => ({ getPropertyValue: () => '' }),
  innerWidth: 1280,
  innerHeight: 900,
  devicePixelRatio: 1,
};

globalThis.window = globalThis.window ?? windowStub;
for (const [k, v] of Object.entries(windowStub)) define(k, v);
define('navigator', windowStub.navigator);
define('document', {
  documentElement: { style: { setProperty: noop }, classList: { add: noop, remove: noop, contains: () => false } },
  body: { appendChild: noop, removeChild: noop, style: {}, classList: { add: noop, remove: noop } },
  head: { appendChild: noop },
  createElement: () => ({ style: {}, setAttribute: noop, appendChild: noop, classList: { add: noop, remove: noop } }),
  createTextNode: () => ({}),
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener: noop,
  removeEventListener: noop,
  visibilityState: 'visible',
});
define('ResizeObserver', class {
  observe() {}
  unobserve() {}
  disconnect() {}
});
define('IntersectionObserver', class {
  observe() {}
  unobserve() {}
  disconnect() {}
});
define('matchMedia', matchMedia);
