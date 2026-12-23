// Fabrique d'icônes de marqueurs (components/MarkerIconFactory.tsx).
// La capture elle-même est native (react-native-view-shot) : elle est simulée,
// et on vérifie ce que l'écran lui DEMANDE, selon la plateforme.

import React from 'react';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';

const mockCapture = jest.fn(async (..._args: unknown[]) => `data:image/png;base64,${'A'.repeat(200)}`);
jest.mock('react-native-view-shot', () => ({
  captureRef: (...args: unknown[]) => mockCapture(...args),
}));

import { useMarkerIcons, type MarkerSpec } from '@/components/MarkerIconFactory';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const Platform = jest.requireActual('react-native').Platform as { OS: string };

const GROUP: MarkerSpec = {
  kind: 'cluster', sig: 'c:#E8A020::4:4:0', color1: '#E8A020', color2: '#E8A020',
  multi: false, label: '4', big: false, n1: 4, n2: 0,
};
const PIN: MarkerSpec = { kind: 'pin', sig: 'p:#E8A020', color: '#E8A020' };

let icons: Record<string, string> = {};
function Harness({ specs }: { specs: MarkerSpec[] }) {
  const result = useMarkerIcons(specs);
  icons = result.icons;
  return <>{result.renderer}</>;
}

let renderer: ReactTestRenderer | null = null;

/** Monte la fabrique, signale la mise en page des vues de capture, attend les captures. */
async function captureAll(specs: MarkerSpec[]) {
  await act(async () => { renderer = TestRenderer.create(<Harness specs={specs} />); });
  const roots = (renderer as unknown as ReactTestRenderer).root.findAll(
    (n) => typeof n.type === 'string' && n.props.collapsable === false && typeof n.props.onLayout === 'function',
  );
  await act(async () => { roots.forEach((v) => v.props.onLayout()); });
  await act(async () => { await new Promise((r) => setTimeout(r, 120)); });
}

beforeEach(() => {
  mockCapture.mockClear();
  icons = {};
});

afterEach(async () => {
  if (renderer) await act(async () => { renderer?.unmount(); });
  renderer = null;
  Platform.OS = 'ios';
});

describe('capture des icônes : taille demandée', () => {
  it('RÉGRESSION Android : la capture garde la taille RÉELLE de la vue (avant : 52 x 52 pixels, un tiers de la taille voulue)', async () => {
    Platform.OS = 'android';
    await captureAll([GROUP, PIN]);

    expect(mockCapture).toHaveBeenCalledTimes(2);
    for (const [, options] of mockCapture.mock.calls as [unknown, Record<string, unknown>][]) {
      // Sur Android, width / height sont des pixels de SORTIE : les donner
      // réduit l'image. Sans eux, l'image a la taille en pixels de la vue.
      expect(options).not.toHaveProperty('width');
      expect(options).not.toHaveProperty('height');
      expect(options).toMatchObject({ format: 'png', quality: 1, result: 'data-uri' });
    }
    expect(Object.keys(icons).sort()).toEqual([GROUP.sig, PIN.sig].sort());
  });

  it('iOS : la demande est inchangée (taille en points, mise à l\'échelle par le système)', async () => {
    await captureAll([GROUP, PIN]);

    const options = (mockCapture.mock.calls as [unknown, Record<string, unknown>][]).map(([, o]) => o);
    expect(options).toEqual([
      { format: 'png', quality: 1, result: 'data-uri', width: 52, height: 52 },
      { format: 'png', quality: 1, result: 'data-uri', width: 48, height: 48 },
    ]);
  });
});
