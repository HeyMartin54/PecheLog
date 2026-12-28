/* eslint-env jest */

// ─── Stockage local : implémentation en mémoire fournie par la bibliothèque ───
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

// ─── Réseau : état pilotable depuis les tests (NetInfo.__setState) ────────────
jest.mock('@react-native-community/netinfo', () => {
  let state = { type: 'wifi', isConnected: true, isInternetReachable: true, details: null };
  const listeners = new Set();
  const api = {
    fetch: jest.fn(() => Promise.resolve(state)),
    addEventListener: jest.fn((listener) => {
      listeners.add(listener);
      listener(state);
      return () => listeners.delete(listener);
    }),
    /** Change l'état réseau et prévient les abonnés, comme le ferait l'OS. */
    __setState(next) {
      state = { ...state, ...next };
      listeners.forEach((l) => l(state));
    },
    __getState() {
      return state;
    },
    __reset() {
      state = { type: 'wifi', isConnected: true, isInternetReachable: true, details: null };
      listeners.clear();
    },
  };
  return { __esModule: true, default: api, ...api };
});

// ─── Système de fichiers : fichiers en mémoire ───────────────────────────────
jest.mock('expo-file-system/legacy', () => {
  const files = new Set();
  const dirs = new Set();
  return {
    __esModule: true,
    documentDirectory: 'file:///documents/',
    cacheDirectory: 'file:///cache/',
    FileSystemUploadType: { BINARY_CONTENT: 0, MULTIPART: 1 },
    getInfoAsync: jest.fn(async (uri) => ({ exists: files.has(uri) || dirs.has(uri), uri })),
    makeDirectoryAsync: jest.fn(async (uri) => { dirs.add(uri); }),
    copyAsync: jest.fn(async ({ from, to }) => {
      if (!files.has(from)) throw new Error(`ENOENT ${from}`);
      files.add(to);
    }),
    deleteAsync: jest.fn(async (uri) => { files.delete(uri); }),
    createUploadTask: jest.fn(),
    /** Tests : déclare un fichier existant. */
    __addFile(uri) { files.add(uri); },
    __hasFile(uri) { return files.has(uri); },
    __reset() { files.clear(); dirs.clear(); },
  };
});

// ─── Préparation des photos (réduction + réenregistrement) ───────────────────
// Rend un fichier « <source>.prepared.jpg » aux dimensions réduites, et garde la
// trace de ce qui a été demandé. __failOn(uri) simule une image illisible.
jest.mock('expo-image-manipulator', () => {
  // Doublure : une image a une taille (3000 × 4000 par défaut), se réduit en gardant
  // ses proportions, et se réenregistre sous `<source>.prepared.jpg`.
  const state = { calls: [], failing: new Set(), sizes: new Map(), live: 0, released: 0 };
  const manipulate = (uri) => {
    state.live += 1;
    const context = {
      resizeTo: null,
      resize(size) { context.resizeTo = size; return context; },
      release() { state.live -= 1; state.released += 1; },
      renderAsync: async () => {
        if (state.failing.has(uri)) throw new Error(`image illisible ${uri}`);
        let { width, height } = state.sizes.get(uri) ?? { width: 3000, height: 4000 };
        if (context.resizeTo?.width) {
          height = Math.round((height * context.resizeTo.width) / width);
          width = context.resizeTo.width;
        } else if (context.resizeTo?.height) {
          width = Math.round((width * context.resizeTo.height) / height);
          height = context.resizeTo.height;
        }
        state.live += 1;
        return {
          width,
          height,
          release() { state.live -= 1; state.released += 1; },
          saveAsync: async (options) => {
            const result = { uri: `${uri}.prepared.jpg`, width, height };
            // Le fichier produit a la taille de l'image rendue (pour une seconde passe).
            state.sizes.set(result.uri, { width, height });
            state.calls.push({ uri, resize: context.resizeTo, options, result });
            return result;
          },
        };
      },
    };
    return context;
  };
  return {
    __esModule: true,
    SaveFormat: { JPEG: 'jpeg', PNG: 'png', WEBP: 'webp' },
    ImageManipulator: { manipulate },
    /** Tests : ce qui a été préparé. */
    __calls: state.calls,
    /** Tests : images encore en mémoire (non libérées). */
    __live: () => state.live,
    __setSize(uri, width, height) { state.sizes.set(uri, { width, height }); },
    __failOn(uri) { state.failing.add(uri); },
    __reset() { state.calls.length = 0; state.failing.clear(); state.sizes.clear(); state.live = 0; state.released = 0; },
  };
});
