// Formulaire de leurre, vérification de photos à la suite (components/LureFormModal.tsx).
// Quand la photo suivante est confiée au formulaire, ses champs sont chargés un rendu
// plus tard : pendant ce rendu-là, les champs affichés sont encore ceux de la photo
// précédente. Un appui sur « Sauvegarder » à cet instant ne doit RIEN publier — sinon
// la photo B partirait avec la fiche de la photo A.

import React, { useLayoutEffect, useState } from 'react';
import { Text } from 'react-native';
import TestRenderer, { act, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';

jest.mock('@/lib/supabase', () => require('./helpers/fakeSupabase'));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
jest.mock('expo-image-picker', () => ({
  launchImageLibraryAsync: jest.fn(),
  launchCameraAsync: jest.fn(),
  requestCameraPermissionsAsync: jest.fn(async () => ({ status: 'granted' })),
}));
const mockAuth = { user: { id: 'u' } as null | { id: string }, cachedUserId: 'u' as string | null };
jest.mock('@/contexts/AuthContext', () => ({ useAuth: () => mockAuth }));

import LureFormModal from '@/components/LureFormModal';
import type { LureDraft, LurePrefill } from '@/lib/lureSpecs';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const prefill = (brand: string, model: string): LurePrefill => ({
  brand, model, size: '', color: '', category: null,
  depthMinM: null, depthMaxM: null, speedMinKmh: null, speedMaxKmh: null,
  targetSpecies: [], usageNotes: '',
});
const PREFILLS: Record<string, LurePrefill> = { A: prefill('Rapala', 'X-Rap'), B: prefill('Mepps', 'Aglia') };

let renderer: ReactTestRenderer | null = null;
let published: { photo: string; model: string | null | undefined }[] = [];
let tappedInTheGap = false;
/** Le bouton était-il désactivé à cet instant ? (première protection ; la seconde est dans le gestionnaire) */
let disabledInTheGap: boolean | undefined;

const textOf = (node: ReactTestInstance) =>
  node.findAllByType(Text).map((n) => ([] as unknown[]).concat(n.props.children).join('')).join(' | ');

function saveButton(): ReactTestInstance | undefined {
  const candidates = (renderer as ReactTestRenderer).root.findAll(
    (n) => typeof n.type !== 'string' && typeof n.props.onPress === 'function' && textOf(n).includes('detail.save'),
  );
  return candidates[candidates.length - 1];
}

async function wait(ms: number) {
  await act(async () => { await new Promise((r) => setTimeout(r, ms)); });
}

/** Un écran qui, une fois la photo A enregistrée, confie la photo B au même formulaire. */
function Parent({ tapInTheGap }: { tapInTheGap: boolean }) {
  const [photo, setPhoto] = useState('A');

  // S'exécute juste après le rendu où le formulaire a reçu la photo B, AVANT que ses
  // champs soient rechargés : c'est là que tombe un appui malchanceux.
  useLayoutEffect(() => {
    if (tapInTheGap && photo === 'B' && !tappedInTheGap) {
      tappedInTheGap = true;
      const save = saveButton();
      disabledInTheGap = save?.props.disabled === true;
      // Le gestionnaire est appelé quand même : il doit refuser de lui-même.
      void save?.props.onPress();
    }
  }, [photo, tapInTheGap]);

  const onSave = async (draft: LureDraft) => {
    published.push({ photo, model: draft.model });
    await new Promise((r) => setTimeout(r, 20)); // le serveur
    if (photo === 'A') setPhoto('B');
    return true;
  };

  return (
    <LureFormModal
      visible
      review={{ key: photo, photoUrl: `https://example.invalid/${photo}.jpg`, prefill: PREFILLS[photo] }}
      onSave={onSave}
      onClose={() => undefined}
    />
  );
}

beforeEach(() => {
  published = [];
  tappedInTheGap = false;
  disabledInTheGap = undefined;
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(async () => {
  if (renderer) await act(async () => { renderer?.unmount(); });
  renderer = null;
  jest.restoreAllMocks();
});

describe('formulaire de leurre : photos vérifiées à la suite', () => {
  it('RÈGLE : un appui entre « photo suivante reçue » et « champs rechargés » ne publie rien', async () => {
    await act(async () => { renderer = TestRenderer.create(<Parent tapInTheGap />); });
    await wait(30);

    await act(async () => { await saveButton()?.props.onPress(); });
    await wait(150);

    expect(tappedInTheGap).toBe(true);
    expect(disabledInTheGap).toBe(true);
    // Jamais la photo B avec la fiche de la photo A
    expect(published).toEqual([{ photo: 'A', model: 'X-Rap' }]);
  });

  it('la photo suivante se publie avec SA fiche, une fois le temps de la lire écoulé', async () => {
    await act(async () => { renderer = TestRenderer.create(<Parent tapInTheGap={false} />); });
    await wait(30);
    await act(async () => { await saveButton()?.props.onPress(); });
    await wait(100);

    // Tout de suite après le passage à la photo B : le bouton n'agit pas encore
    await act(async () => { await saveButton()?.props.onPress(); });
    await wait(50);
    expect(published).toEqual([{ photo: 'A', model: 'X-Rap' }]);

    await wait(800);
    await act(async () => { await saveButton()?.props.onPress(); });
    await wait(100);
    expect(published).toEqual([{ photo: 'A', model: 'X-Rap' }, { photo: 'B', model: 'Aglia' }]);
  });

  it('un formulaire ordinaire (création d\'un leurre) n\'attend pas : le premier appui enregistre', async () => {
    const saved: (string | null | undefined)[] = [];
    await act(async () => {
      renderer = TestRenderer.create(
        <LureFormModal visible initialModel="Wabler" onSave={async (draft) => { saved.push(draft.model); return true; }} onClose={() => undefined} />,
      );
    });
    await wait(30);

    await act(async () => { await saveButton()?.props.onPress(); });
    await wait(50);

    expect(saved).toEqual(['Wabler']);
  });
});
