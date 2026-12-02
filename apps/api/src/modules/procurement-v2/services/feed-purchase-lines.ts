import { BadRequestException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';

type PurchaseLine = { itemCode?: string | null; itemName?: string | null; unit?: string | null };

export async function validateFeedPurchaseLines(manager: EntityManager, items: PurchaseLine[], requireResolved = false) {
  const codes = [...new Set(items.map(item => item.itemCode?.trim()).filter(Boolean))];
  const unresolved = requireResolved
    ? [...new Set(items.filter(item => !item.itemCode?.trim()).map(item => item.itemName?.trim().toLowerCase()).filter(Boolean))]
    : [];
  if (!codes.length && !unresolved.length) return;
  const materials: Array<{ material_code: string; normalized_name: string; status: string; unit: string }> = await manager.query(
    `SELECT material_code,lower(btrim(material_name)) AS normalized_name,status,unit FROM mst_materials
     WHERE material_type='FEED_RAW' AND (material_code=ANY($1::text[]) OR lower(btrim(material_name))=ANY($2::text[]))
     ORDER BY material_code FOR SHARE`, [codes, unresolved],
  );
  const byCode = new Map(materials.map(material => [material.material_code, material]));
  const feedNames = new Set(materials.map(material => material.normalized_name));
  for (const [index, item] of items.entries()) {
    const code = item.itemCode?.trim();
    if (!code && requireResolved && item.itemName && feedNames.has(item.itemName.trim().toLowerCase())) {
      throw new BadRequestException('第 ' + (index + 1) + ' 行饲料缺少原物料码，请核对后再办理采购');
    }
    const material = code ? byCode.get(code) : undefined;
    if (material && (item.itemCode !== code || material.status !== 'ACTIVE' || !material.unit?.trim() || item.unit !== material.unit)) {
      throw new BadRequestException('第 ' + (index + 1) + ' 行饲料须使用启用的原物料码和库存基本单位');
    }
  }
}
