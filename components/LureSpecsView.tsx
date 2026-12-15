import { StyleSheet, Text, View } from 'react-native';

import { useSettings } from '@/contexts/SettingsContext';
import { useSpeciesColors } from '@/lib/hooks/useSpeciesColors';
import { formatDepthRange, formatSpeedRange, type CatalogLure } from '@/lib/lureSpecs';
import { colors, radius, spacing } from '@/lib/theme';

type Props = {
  catalog: CatalogLure;
};

/**
 * Caractéristiques de référence d'une fiche du catalogue, en lecture seule :
 * profondeur visée, vitesse de traîne, espèces cibles, conseil d'utilisation.
 * Utilisé par le détail d'un leurre et par le formulaire (fiche non modifiable).
 */
export default function LureSpecsView({ catalog }: Props) {
  const { t } = useSettings();
  const { getColor } = useSpeciesColors();

  const depth = formatDepthRange(catalog.depth_min_m, catalog.depth_max_m, t);
  const speed = formatSpeedRange(catalog.speed_min_kmh, catalog.speed_max_kmh, t);
  const species = catalog.target_species ?? [];
  const isEmpty = !depth && !speed && species.length === 0 && !catalog.usage_notes && !catalog.category;

  if (isEmpty) {
    return <Text style={styles.empty}>{t('lureDetail.noSpecs')}</Text>;
  }

  return (
    <View style={styles.container}>
      {!!catalog.category && (
        <View style={styles.row}>
          <Text style={styles.label}>{t('lureForm.category')}</Text>
          <Text style={styles.value}>{catalog.category}</Text>
        </View>
      )}
      {!!depth && (
        <View style={styles.row}>
          <Text style={styles.label}>{t('lureDetail.depth')}</Text>
          <Text style={styles.value}>{depth}</Text>
        </View>
      )}
      {!!speed && (
        <View style={styles.row}>
          <Text style={styles.label}>{t('lureDetail.speed')}</Text>
          <Text style={styles.value}>{speed}</Text>
        </View>
      )}
      {species.length > 0 && (
        <View style={styles.block}>
          <Text style={styles.label}>{t('lureForm.species')}</Text>
          <View style={styles.chips}>
            {species.map((name) => (
              <View key={name} style={styles.chip}>
                <View style={[styles.dot, { backgroundColor: getColor(name) }]} />
                <Text style={styles.chipText}>{name}</Text>
              </View>
            ))}
          </View>
        </View>
      )}
      {!!catalog.usage_notes && (
        <View style={styles.block}>
          <Text style={styles.label}>{t('lureForm.usageNotes')}</Text>
          <Text style={styles.tip}>{catalog.usage_notes}</Text>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: spacing.md,
  },
  empty: {
    fontSize: 14,
    color: colors.textMuted,
    lineHeight: 20,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: spacing.md,
  },
  block: {
    gap: spacing.sm,
  },
  label: {
    fontSize: 13,
    color: colors.textMuted,
  },
  value: {
    flexShrink: 1,
    fontSize: 15,
    fontWeight: '600',
    color: colors.textPrimary,
    textAlign: 'right',
  },
  chips: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
    borderRadius: radius.full,
    backgroundColor: colors.surface2,
    borderWidth: 1,
    borderColor: colors.border,
  },
  dot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  chipText: {
    fontSize: 13,
    color: colors.textPrimary,
  },
  tip: {
    fontSize: 14,
    color: colors.textPrimary,
    lineHeight: 20,
  },
});
