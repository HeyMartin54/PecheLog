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

// ─── Outil d'image (réduction, découpe, réenregistrement) ────────────────────
// Doublure : une image a une taille (3000 × 4000 par défaut), se découpe, se réduit en
// gardant ses proportions, et se réenregistre dans un fichier nommé d'après sa source :
// « <source>.prepared.jpg », « <source>.scan.jpg » (contenu demandé en base64) ou
// « <source>.crop<n>.jpg ». Elle garde la trace de ce qui a été demandé et de ce qui
// est encore en mémoire. __failOn(uri) simule une image illisible.
jest.mock('expo-image-manipulator', () => {
  const state = {
    calls: [], failing: new Set(), sizes: new Map(), base64: new Map(),
    live: 0, released: 0, crops: 0, failingCrops: new Set(), decoded: [], rendered: 0,
  };
  // `source` : l'adresse d'un fichier, ou une image déjà décodée (rendue par renderAsync).
  const manipulate = (source) => {
    const fromImage = typeof source !== 'string';
    const uri = fromImage ? source.__uri : source;
    state.live += 1;
    const context = {
      resizeTo: null,
      cropTo: null,
      resize(size) { context.resizeTo = size; return context; },
      crop(rect) { context.cropTo = rect; return context; },
      reset() { context.resizeTo = null; context.cropTo = null; return context; },
      release() { state.live -= 1; state.released += 1; },
      renderAsync: async () => {
        if (state.failing.has(uri)) throw new Error(`image illisible ${uri}`);
        if (fromImage && source.__released) throw new Error('image déjà libérée');
        // Un fichier est décodé à chaque fois ; une image déjà décodée ne l'est pas de nouveau.
        if (!fromImage) state.decoded.push(uri);
        let { width, height } = fromImage ? source : (state.sizes.get(uri) ?? { width: 3000, height: 4000 });
        const crop = context.cropTo;
        if (crop) {
          const index = state.crops;
          state.crops += 1;
          if (state.failingCrops.has(index)) throw new Error('découpe impossible');
          // Comme l'outil réel sur Android : une découpe qui sort de l'image est refusée.
          const inside = crop.originX >= 0 && crop.originY >= 0 && crop.width > 0 && crop.height > 0 &&
            crop.originX + crop.width <= width && crop.originY + crop.height <= height &&
            [crop.originX, crop.originY, crop.width, crop.height].every(Number.isInteger);
          if (!inside) throw new Error(`découpe hors de l'image ${JSON.stringify(crop)} dans ${width}×${height}`);
          width = crop.width;
          height = crop.height;
        }
        if (context.resizeTo?.width) {
          height = Math.round((height * context.resizeTo.width) / width);
          width = context.resizeTo.width;
        } else if (context.resizeTo?.height) {
          width = Math.round((width * context.resizeTo.height) / height);
          height = context.resizeTo.height;
        }
        state.live += 1;
        state.rendered += 1;
        const image = {
          width,
          height,
          // Dans un navigateur, l'image rendue est gardée derrière une adresse « blob: ».
          uri: `blob:rendered-${state.rendered}`,
          __uri: uri,
          __released: false,
          release() { image.__released = true; state.live -= 1; state.released += 1; },
          saveAsync: async (options) => {
            const suffix = crop ? `crop${state.calls.filter((c) => c.crop).length}` : options?.base64 ? 'scan' : 'prepared';
            const result = { uri: `${uri}.${suffix}.jpg`, width, height };
            if (options?.base64) result.base64 = state.base64.get(uri) ?? '';
            // Le fichier produit a la taille de l'image rendue (pour une seconde passe).
            state.sizes.set(result.uri, { width, height });
            state.calls.push({ uri, resize: context.resizeTo, crop, options, result });
            return result;
          },
        };
        return image;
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
    /** Tests : fichiers décodés (une image déjà en mémoire n'est pas décodée de nouveau). */
    __decoded: state.decoded,
    /** Tests : images encore en mémoire (non libérées). */
    __live: () => state.live,
    __setSize(uri, width, height) { state.sizes.set(uri, { width, height }); },
    /** Tests : contenu (JPEG en base64) rendu pour une image tirée de ce fichier. */
    __setBase64(uri, base64) { state.base64.set(uri, base64); },
    __failOn(uri) { state.failing.add(uri); },
    /** Tests : la n-ième découpe (à partir de 0) échoue. */
    __failCrop(index) { state.failingCrops.add(index); },
    __reset() {
      state.calls.length = 0; state.decoded.length = 0; state.failing.clear(); state.sizes.clear();
      state.base64.clear(); state.failingCrops.clear(); state.live = 0; state.released = 0; state.crops = 0;
      state.rendered = 0;
    },
  };
});
