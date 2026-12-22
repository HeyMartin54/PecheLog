import { Ionicons } from '@expo/vector-icons';
import { Tabs, useRouter } from 'expo-router';
import React, { useEffect } from 'react';
import { StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useClientOnlyValue } from '@/components/useClientOnlyValue';
import { useAuth } from '@/contexts/AuthContext';
import { useSettings } from '@/contexts/SettingsContext';
import { useNetworkStatus } from '@/lib/hooks/useNetworkStatus';
import { colors } from '@/lib/theme';

function TabBarIcon(props: {
  name: React.ComponentProps<typeof Ionicons>['name'];
  color: string;
  focused: boolean;
}) {
  return (
    <View style={[tabIconStyles.wrapper, props.focused && tabIconStyles.wrapperActive]}>
      <Ionicons size={22} {...props} />
    </View>
  );
}

const tabIconStyles = StyleSheet.create({
  wrapper: {
    width: 40,
    height: 32,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 10,
  },
  wrapperActive: {
    backgroundColor: colors.accentSubtle,
  },
});

export default function TabLayout() {
  const router = useRouter();
  const { session, initializing, cachedUserId } = useAuth();
  const { t } = useSettings();
  const isConnected = useNetworkStatus();
  const insets = useSafeAreaInsets();

  useEffect(() => {
    if (!initializing && !session) {
      // Utilisateur déjà connu, mais état du réseau pas encore reçu (null au montage) :
      // attendre de le connaître avant de renvoyer au login. Sans cette attente, l'entrée
      // en mode hors-ligne depuis l'écran de login repartait aussitôt vers le login
      // (boucle de redirections → écran d'erreur).
      if (isConnected === null && cachedUserId !== null) return;
      // Hors-ligne avec un userId connu → accès en lecture seule au cache, pas de redirect
      const hasOfflineAccess = isConnected === false && cachedUserId !== null;
      if (!hasOfflineAccess) {
        router.replace('/login');
      }
    }
  }, [session, initializing, isConnected, cachedUserId, router]);

  return (
    <Tabs
      screenOptions={{
        tabBarActiveTintColor: colors.tabActive,
        tabBarInactiveTintColor: colors.tabInactive,
        tabBarStyle: {
          backgroundColor: colors.tabBar,
          borderTopColor: colors.tabBarBorder,
          borderTopWidth: StyleSheet.hairlineWidth,
          height: 60 + insets.bottom,
          paddingBottom: 8 + insets.bottom,
          paddingTop: 6,
        },
        tabBarLabelStyle: {
          fontSize: 11,
          fontWeight: '500',
          marginTop: 2,
        },
        headerStyle: {
          backgroundColor: colors.tabBar,
        },
        headerTintColor: colors.textPrimary,
        headerTitleStyle: { fontWeight: '600' },
        headerShown: useClientOnlyValue(false, false),
      }}>
      <Tabs.Screen
        name="index"
        options={{
          title: t('tabs.home'),
          tabBarIcon: ({ color, focused }) => (
            <TabBarIcon name="home" color={color} focused={focused} />
          ),
        }}
      />
      <Tabs.Screen
        name="two"
        options={{ href: null }}
      />
      <Tabs.Screen
        name="map"
        options={{
          title: t('tabs.map'),
          tabBarIcon: ({ color, focused }) => (
            <TabBarIcon name="map" color={color} focused={focused} />
          ),
        }}
      />
      <Tabs.Screen
        name="stats"
        options={{
          title: t('tabs.stats'),
          tabBarIcon: ({ color, focused }) => (
            <TabBarIcon name="bar-chart" color={color} focused={focused} />
          ),
        }}
      />
      <Tabs.Screen
        name="trip"
        options={{
          title: t('tabs.trip'),
          tabBarIcon: ({ color, focused }) => (
            <TabBarIcon name="boat" color={color} focused={focused} />
          ),
        }}
      />
      <Tabs.Screen
        name="settings"
        options={{
          title: t('tabs.settings'),
          tabBarIcon: ({ color, focused }) => (
            <TabBarIcon name="settings" color={color} focused={focused} />
          ),
        }}
      />
    </Tabs>
  );
}
