import { DateTimePickerAndroid } from '@react-native-community/datetimepicker';

// ─── Sélecteurs de date et d'heure d'Android, ouverts par un APPEL ───────────
//
// Sur Android, le composant <DateTimePicker> n'affiche rien : il ouvre un
// dialogue natif, et le ROUVRE à chaque nouveau rendu de l'écran (son `onChange`
// et sa `value` changent d'identité à chaque rendu). Le dialogue déjà affiché
// est alors « mis à jour » avec la valeur de départ : le jour que le pêcheur
// vient de toucher est effacé, et le résultat est remis à la fonction d'un
// rendu périmé (qui ne connaît ni la position ni la date du moment).
//
// Ici le dialogue est ouvert UNE fois, par un appel, et son résultat arrive par
// une promesse : l'appelant le traite avec l'état du moment (références).
//
// iOS garde le composant (sélecteur intégré à l'écran, sans dialogue).
//
// Remarque : si un dialogue du même type est déjà ouvert, Android le garde et
// ne répond jamais au second appel. La promesse de ce second appel reste donc
// en suspens : ne jamais faire dépendre un état « occupé » de son retour.

export type AndroidPickerOptions = {
  minimumDate?: Date;
  maximumDate?: Date;
  is24Hour?: boolean;
};

/**
 * Ouvre le dialogue de date OU d'heure. Retourne la valeur choisie, ou null si
 * le dialogue est fermé sans choix (Annuler, retour, toucher à côté).
 */
export function pickAndroid(
  mode: 'date' | 'time',
  value: Date,
  options: AndroidPickerOptions = {},
): Promise<Date | null> {
  return new Promise((resolve) => {
    try {
      DateTimePickerAndroid.open({
        mode,
        value,
        ...(options.minimumDate ? { minimumDate: options.minimumDate } : null),
        ...(options.maximumDate ? { maximumDate: options.maximumDate } : null),
        ...(options.is24Hour != null ? { is24Hour: options.is24Hour } : null),
        // À la fermeture sans choix, Android appelle quand même onChange AVEC la
        // valeur de départ : seul le type de l'événement dit s'il y a eu un choix.
        onChange: (event, date) => resolve(event?.type === 'set' && date ? date : null),
        onError: () => resolve(null),
      });
    } catch {
      resolve(null);
    }
  });
}

/**
 * Date puis heure, l'une après l'autre (Android n'a pas de dialogue combiné).
 *
 *  - Annuler à l'étape de la date : null (rien ne change).
 *  - Annuler à l'étape de l'heure : la date choisie est gardée, avec l'heure
 *    de départ.
 *
 * `maximumDate` ne borne que le calendrier (le dialogue d'heure d'Android ne
 * connaît pas de borne).
 */
export async function pickAndroidDateTime(
  current: Date,
  options: AndroidPickerOptions = {},
): Promise<Date | null> {
  const day = await pickAndroid('date', current, options);
  if (!day) return null;

  const withDay = new Date(day);
  withDay.setHours(current.getHours(), current.getMinutes(), 0, 0);

  const time = await pickAndroid('time', withDay, { is24Hour: options.is24Hour });
  if (!time) return withDay;

  const result = new Date(withDay);
  result.setHours(time.getHours(), time.getMinutes(), 0, 0);
  return result;
}

/**
 * Ferme le dialogue de date ou d'heure s'il est ouvert. À appeler quand l'écran
 * qui l'a ouvert disparaît : le composant <DateTimePicker> le faisait tout seul
 * en se démontant ; sans cela, le dialogue restait affiché par-dessus l'écran
 * précédent. Sans effet (et sans erreur) s'il n'y en a pas.
 */
export function dismissAndroidPickers(): void {
  for (const mode of ['date', 'time'] as const) {
    try {
      const closing = DateTimePickerAndroid.dismiss(mode) as Promise<boolean> | undefined;
      // dismiss() rend une promesse : un refus ne doit pas remonter
      closing?.catch?.(() => undefined);
    } catch {
      /* aucun dialogue, ou module natif indisponible */
    }
  }
}
