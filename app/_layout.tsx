import FontAwesome from '@expo/vector-icons/FontAwesome';
import { DarkTheme, DefaultTheme, ThemeProvider } from '@react-navigation/native';
import { useFonts } from 'expo-font';
import { Stack } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { useEffect, useLayoutEffect } from 'react';
import { StyleSheet, View } from 'react-native';
import 'react-native-reanimated';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { useColorScheme } from '@/components/useColorScheme';
import { AuthProvider } from '@/contexts/AuthContext';
import { useAuth } from '@/contexts/AuthContext';
import { SettingsProvider, useSettings } from '@/contexts/SettingsContext';
import { setCatchStoreUser } from '@/lib/catchStore';
import { notify } from '@/lib/dialogs';
import { refreshLureBox, setLurePhotoFailureHandler } from '@/lib/hooks/useLureBox';
import { setTripStorageUser } from '@/lib/tripStorage';
import { setSyncIdentity, startSyncEngine } from '@/lib/syncEngine';

export {
  // Catch any errors thrown by the Layout component.
  ErrorBoundary,
} from 'expo-router';

export const unstable_settings = {
  // Lancer l'app sur l'écran de login par défaut.
  initialRouteName: 'login',
};

// Prevent the splash screen from auto-hiding before asset loading is complete.
SplashScreen.preventAutoHideAsync();

export default function RootLayout() {
  const [loaded, error] = useFonts({
    SpaceMono: require('../assets/fonts/SpaceMono-Regular.ttf'),
    ...FontAwesome.font,
  });

  // Expo Router uses Error Boundaries to catch errors in the navigation tree.
  useEffect(() => {
    if (error) throw error;
  }, [error]);

  useEffect(() => {
    if (loaded) {
      SplashScreen.hideAsync();
    }
  }, [loaded]);

  if (!loaded) {
    return null;
  }

  return <RootLayoutNav />;
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
});

// Branche l'identité de l'utilisateur sur les services locaux de l'app :
//  - le magasin des prises (lecture locale immédiate pour tous les écrans) ;
//  - les voyages (rangés par compte) ;
//  - le moteur de synchronisation (envoi de la file dès que possible) ;
//  - la boîte à leurres (relue quand une session devient disponible).
// Les règles de déclenchement sont dans lib/syncEngine.ts.
function SyncManager() {
  const { user, cachedUserId } = useAuth();
  const { t } = useSettings();
  const sessionUserId = user?.id ?? null;
  const knownUserId = sessionUserId ?? cachedUserId;

  useEffect(() => startSyncEngine(), []);

  // Les voyages sont rangés par compte, et les écrans les lisent directement
  // (pas d'abonnement comme pour les prises). Le compte doit donc être connu du
  // rangement AVANT que les écrans ne relisent : un effet « layout » s'exécute
  // avant tous les effets ordinaires du même rendu, quel que soit l'ordre des
  // composants.
  useLayoutEffect(() => {
    setTripStorageUser(knownUserId);
  }, [knownUserId]);

  useEffect(() => {
    // Les données locales sont chargées dès que l'on sait QUI est l'utilisateur,
    // même sans session valide (hors-ligne).
    setCatchStoreUser(knownUserId);
    setSyncIdentity(sessionUserId, knownUserId);
  }, [sessionUserId, knownUserId]);

  // Boîte à leurres : relue dès qu'une session est là (les leurres créés
  // hors-ligne partent à ce moment, et avec chaque passage du moteur).
  useEffect(() => {
    if (sessionUserId) refreshLureBox(sessionUserId);
  }, [sessionUserId]);

  // La photo d'un leurre est envoyée après la fermeture du formulaire : si elle
  // ne part pas, c'est ici (composant toujours monté) que l'on prévient.
  useEffect(() => {
    setLurePhotoFailureHandler(() => notify(t('lures.photoWarnTitle'), t('lures.photoWarnBody')));
    return () => setLurePhotoFailureHandler(null);
  }, [t]);

  return null;
}

function RootLayoutNav() {
  const colorScheme = useColorScheme();

  return (
    <SafeAreaProvider>
      <AuthProvider>
        <SettingsProvider>
        <ThemeProvider value={colorScheme === 'dark' ? DarkTheme : DefaultTheme}>
          <View style={styles.root}>
            <Stack>
              <Stack.Screen name="login" options={{ headerShown: false }} />
              {/* gestureEnabled: false — sur iOS, le balayage « retour » depuis un
                  onglet ne doit pas ramener à l'écran de connexion resté dessous */}
              <Stack.Screen name="(tabs)" options={{ headerShown: false, gestureEnabled: false }} />
              <Stack.Screen name="auth/callback" options={{ headerShown: false }} />
              <Stack.Screen name="catch-detail" options={{ headerShown: false }} />
              <Stack.Screen name="plan-trip" options={{ headerShown: false }} />
              <Stack.Screen name="my-lures" options={{ headerShown: false }} />
              <Stack.Screen name="lure-detail" options={{ headerShown: false }} />
              <Stack.Screen name="lure-catalog" options={{ headerShown: false }} />
              <Stack.Screen name="lure-import" options={{ headerShown: false }} />
              <Stack.Screen name="my-species" options={{ headerShown: false }} />
              <Stack.Screen name="log-catch" options={{ headerShown: false }} />
              <Stack.Screen name="modal" options={{ presentation: 'modal' }} />
            </Stack>
            <SyncManager />
          </View>
        </ThemeProvider>
        </SettingsProvider>
      </AuthProvider>
    </SafeAreaProvider>
  );
}

