import { useDictOptions } from '@/hooks/useDictOptions';
import { useLanguage } from '@/contexts/LanguageContext';

type VetMaterialClassification = {
  material_code?: string | null;
  effective_vet_kind?: string | null;
  vet_kind_source?: 'EXPLICIT' | 'LEGACY' | 'UNCLASSIFIED' | null;
};

export function useVetKindLabel() {
  const { codeMap } = useDictOptions('BRD_VET_MATERIAL_KIND');
  const { t } = useLanguage();
  return (row: VetMaterialClassification) => {
    if (!row.material_code) return t('breeding.vet.legacyLot', '历史药品库存，领用前须核实实物、物料和单位');
    const kind = row.effective_vet_kind;
    const label = kind ? codeMap[kind] ?? kind : '';
    if (row.vet_kind_source === 'LEGACY') return `${label} · ${t('breeding.vet.kindLegacy', '历史兼容，主档待补')}`;
    if (row.vet_kind_source === 'EXPLICIT') return `${label} · ${t('breeding.vet.kindExplicit', '主档已维护')}`;
    return row.vet_kind_source === 'UNCLASSIFIED'
      ? t('breeding.vet.kindUnclassified', '用途待确认')
      : t('vet.kindUnknown', '用途信息暂不可用');
  };
}
