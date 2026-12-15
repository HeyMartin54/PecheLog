import { Alert, Platform } from 'react-native';

// ─── Dialogues multiplateformes ───────────────────────────────────────────────
// Sur le web, `Alert.alert` de react-native-web ne fait RIEN (méthode vide) :
// un message d'erreur ou une confirmation n'apparaîtrait jamais. Ces deux helpers
// utilisent Alert.alert sur mobile et window.alert / window.confirm sur le web
// (même approche que app/(tabs)/map.web.tsx et lib/shareCatch.ts).

/** Affiche un message d'information ou d'erreur. */
export function notify(title: string, message?: string): void {
  if (Platform.OS === 'web') {
    if (typeof window !== 'undefined') {
      window.alert(message ? `${title}\n\n${message}` : title);
    }
    return;
  }
  Alert.alert(title, message);
}

export type ConfirmOptions = {
  title: string;
  message?: string;
  confirmLabel: string;
  cancelLabel: string;
  /** Bouton de confirmation en rouge (suppression, retrait…). */
  destructive?: boolean;
};

/** Demande une confirmation. Résout `true` seulement si l'utilisateur confirme. */
export function confirmAction(options: ConfirmOptions): Promise<boolean> {
  const { title, message, confirmLabel, cancelLabel, destructive } = options;

  if (Platform.OS === 'web') {
    if (typeof window === 'undefined') return Promise.resolve(false);
    return Promise.resolve(window.confirm(message ? `${title}\n\n${message}` : title));
  }

  return new Promise<boolean>((resolve) => {
    Alert.alert(
      title,
      message,
      [
        { text: cancelLabel, style: 'cancel', onPress: () => resolve(false) },
        {
          text: confirmLabel,
          style: destructive ? 'destructive' : 'default',
          onPress: () => resolve(true),
        },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
}
