// `navigation.isFocused()` — ce sur quoi repose la garde « naviguer seulement
// si l'on est encore l'écran du dessus » du formulaire de prise
// (app/log-catch.tsx). `router.back()` agit sur l'écran du dessus, quel qu'il
// soit : après une attente, l'écran doit pouvoir savoir que ce n'est plus lui.
//
// Ici, la vraie bibliothèque de navigation (une pile minimale, sans vue
// native) : l'objet `navigation` gardé par un écran doit répondre « non » dès
// que cet écran est recouvert ou fermé, sans attendre un nouveau rendu.

import React from 'react';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';
import {
  NavigationContainer,
  StackRouter,
  createNavigationContainerRef,
  createNavigatorFactory,
  useNavigation,
  useNavigationBuilder,
} from '@react-navigation/native';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** Pile sans vue native : tous les écrans de l'état sont montés. */
function PlainStack(props: any) {
  const { state, descriptors, NavigationContent } = useNavigationBuilder(StackRouter, props);
  return (
    <NavigationContent>
      {state.routes.map((route: { key: string }) => (
        <React.Fragment key={route.key}>{descriptors[route.key].render()}</React.Fragment>
      ))}
    </NavigationContent>
  );
}
const Stack: any = (createNavigatorFactory(PlainStack as any) as any)();

/** L'objet `navigation` reçu par chaque écran (comme `useNavigation()` dans le formulaire). */
const captured: Record<string, { isFocused: () => boolean }> = {};
function Screen({ name }: { name: string }) {
  captured[name] = useNavigation();
  return null;
}

describe('navigation.isFocused() d\'un écran de la pile', () => {
  const ref = createNavigationContainerRef<any>();
  let renderer: ReactTestRenderer;

  beforeEach(async () => {
    await act(async () => {
      renderer = TestRenderer.create(
        <NavigationContainer ref={ref}>
          <Stack.Navigator>
            <Stack.Screen name="accueil">{() => <Screen name="accueil" />}</Stack.Screen>
            <Stack.Screen name="formulaire">{() => <Screen name="formulaire" />}</Stack.Screen>
            <Stack.Screen name="autre">{() => <Screen name="autre" />}</Stack.Screen>
          </Stack.Navigator>
        </NavigationContainer>,
      );
    });
    await act(async () => { ref.navigate('formulaire'); });
  });

  afterEach(async () => {
    await act(async () => { renderer.unmount(); });
  });

  test('écran du dessus : oui', () => {
    expect(captured.formulaire.isFocused()).toBe(true);
    expect(captured.accueil.isFocused()).toBe(false);
  });

  test('recouvert par un autre écran : non ; de nouveau au-dessus : oui', async () => {
    const form = captured.formulaire;
    await act(async () => { ref.navigate('autre'); });
    expect(form.isFocused()).toBe(false);

    await act(async () => { ref.goBack(); });
    expect(form.isFocused()).toBe(true);
  });

  test('fermé (retour) : non, même si un autre écran est ouvert ensuite', async () => {
    const form = captured.formulaire;
    await act(async () => { ref.goBack(); });
    expect(form.isFocused()).toBe(false);
    expect(captured.accueil.isFocused()).toBe(true);

    await act(async () => { ref.navigate('autre'); });
    expect(form.isFocused()).toBe(false);
  });

  test('la réponse est à jour tout de suite après « retour », sans attendre un nouveau rendu', async () => {
    const form = captured.formulaire;
    let answer: boolean | null = null;
    await act(async () => {
      ref.goBack();
      answer = form.isFocused();
    });
    expect(answer).toBe(false);
  });
});
