// Préférences d'unités : l'appareil est la source de vérité, le profil sert à
// retrouver ses unités sur un nouvel appareil.
//
// Régression couverte : un choix d'unités fait sans réseau (ou dont l'envoi
// avait échoué) était écrasé par l'ancienne valeur du profil au lancement
// suivant — l'app repassait en livres alors que le pêcheur saisissait des kilos.

import AsyncStorage from '@react-native-async-storage/async-storage';
import NetInfo from '@react-native-community/netinfo';
import React from 'react';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';

import { server } from './helpers/fakeSupabase';

jest.mock('@/lib/supabase', () => require('./helpers/fakeSupabase'));

const mockAuth = { user: null as null | { id: string } };
jest.mock('@/contexts/AuthContext', () => ({ useAuth: () => mockAuth }));

import { SettingsProvider, useSettings } from '@/contexts/SettingsContext';
import type { AppSettings } from '@/lib/settingsStorage';

const net = NetInfo as unknown as { __setState: (s: object) => void; __reset: () => void };
const USER = 'user-1';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Api = ReturnType<typeof useSettings>;
let api: Api;
function Probe() {
  api = useSettings();
  return null;
}

let renderer: ReactTestRenderer | null = null;

async function flush(ms = 20) {
  await act(async () => { await new Promise((r) => setTimeout(r, ms)); });
}

/** Lance l'app (monte le fournisseur de réglages) et attend le chargement local. */
async function launch() {
  await act(async () => {
    renderer = TestRenderer.create(
      <SettingsProvider>
        <Probe />
      </SettingsProvider>,
    );
  });
  await flush();
}

/** Ferme l'app : seul le stockage de l'appareil survit. */
async function quit() {
  if (renderer) await act(async () => { renderer?.unmount(); });
  renderer = null;
}

async function update(partial: Partial<AppSettings>) {
  await act(async () => { api.updateSettings(partial); });
  await flush();
}

const profile = () => server.rows('profiles')[0];

beforeEach(async () => {
  await AsyncStorage.clear();
  server.reset();
  net.__reset();
  mockAuth.user = { id: USER };
  // Profil tel que l'a laissé un autre appareil : °C, lb, pouces
  server.rows('profiles').push({ id: USER, units_temp: 'C', units_weight: 'lb', units_length: 'in' });
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(async () => {
  await quit();
  jest.restoreAllMocks();
});

describe('unités : l\'appareil fait foi', () => {
  it('RÉGRESSION : un choix fait SANS réseau survit au lancement suivant et finit sur le profil', async () => {
    await launch();
    net.__setState({ isConnected: false, isInternetReachable: false });
    server.online = false;

    await update({ weightUnit: 'kg' });
    expect(api.settings.weightUnit).toBe('kg');
    expect(profile().units_weight).toBe('lb'); // rien n'a pu partir

    // L'app est fermée, le réseau revient, l'app est relancée
    await quit();
    net.__reset();
    server.online = true;
    await launch();

    // Avant : le profil (lb) écrasait le choix local. Maintenant le choix
    // local est conservé ET envoyé.
    expect(api.settings.weightUnit).toBe('kg');
    expect(profile().units_weight).toBe('kg');

    // … et une fois envoyé, plus aucun envoi aux lancements suivants
    await quit();
    server.log.length = 0;
    await launch();
    expect(server.count('profiles', 'update')).toBe(0);
    expect(api.settings.weightUnit).toBe('kg');
  });

  it('RÉGRESSION : un choix fait sans session (jeton expiré) est envoyé quand la session revient', async () => {
    mockAuth.user = null;
    await launch();
    await update({ tempUnit: 'F' });
    expect(profile().units_temp).toBe('C');

    await quit();
    mockAuth.user = { id: USER };
    await launch();

    expect(api.settings.tempUnit).toBe('F');
    expect(profile().units_temp).toBe('F');
  });

  it('un envoi refusé par le serveur n\'efface pas le choix local, et sera retenté', async () => {
    await launch();
    server.failures.push({
      table: 'profiles',
      op: 'update',
      result: { data: null, error: { message: 'upstream timeout', code: '' }, status: 503 },
    });

    await update({ lengthUnit: 'cm' });
    expect(profile().units_length).toBe('in');

    await quit();
    await launch();
    expect(api.settings.lengthUnit).toBe('cm');
    expect(profile().units_length).toBe('cm');
  });

  it('en ligne : le choix part tout de suite', async () => {
    await launch();
    await update({ weightUnit: 'kg', lengthUnit: 'cm' });
    expect(profile()).toMatchObject({ units_weight: 'kg', units_length: 'cm', units_temp: 'C' });
  });
});

describe('unités : nouvel appareil', () => {
  it('reprend les unités du profil au premier lancement, une seule fois', async () => {
    Object.assign(profile(), { units_temp: 'F', units_weight: 'kg', units_length: 'cm' });

    await launch();
    expect(api.settings).toMatchObject({ tempUnit: 'F', weightUnit: 'kg', lengthUnit: 'cm' });

    // Le profil change ailleurs : cet appareil garde ce qu'il affiche
    await quit();
    Object.assign(profile(), { units_weight: 'lb' });
    server.log.length = 0;
    await launch();
    expect(api.settings.weightUnit).toBe('kg');
    expect(server.count('profiles', 'select')).toBe(0);
  });

  it('premier lancement SANS réseau : unités par défaut, puis celles du profil au lancement suivant', async () => {
    Object.assign(profile(), { units_weight: 'kg' });
    net.__setState({ isConnected: false, isInternetReachable: false });
    server.online = false;
    await launch();
    expect(api.settings.weightUnit).toBe('lb');

    await quit();
    net.__reset();
    server.online = true;
    await launch();
    expect(api.settings.weightUnit).toBe('kg');
  });

  it('changer seulement la LANGUE n\'envoie rien au profil et n\'empêche pas de reprendre ses unités', async () => {
    Object.assign(profile(), { units_weight: 'kg' });
    net.__setState({ isConnected: false, isInternetReachable: false });
    server.online = false;
    await launch();

    await update({ language: 'en' });
    expect(api.settings.language).toBe('en');

    await quit();
    net.__reset();
    server.online = true;
    server.log.length = 0;
    await launch();

    // Les unités du profil sont reprises (avant : les unités par défaut de cet
    // appareil auraient été envoyées par-dessus celles du profil)
    expect(api.settings).toMatchObject({ language: 'en', weightUnit: 'kg' });
    expect(server.count('profiles', 'update')).toBe(0);
    expect(profile().units_weight).toBe('kg');
  });

  it('installation existante (réglages enregistrés avant ce suivi) : jamais écrasée par le profil', async () => {
    await AsyncStorage.setItem(
      '@pechelog_settings_v1',
      JSON.stringify({ tempUnit: 'C', weightUnit: 'kg', lengthUnit: 'cm', language: 'fr' }),
    );

    await launch();

    expect(api.settings).toMatchObject({ weightUnit: 'kg', lengthUnit: 'cm' });
    expect(profile().units_weight).toBe('lb'); // le profil n'est pas touché non plus
  });
});
