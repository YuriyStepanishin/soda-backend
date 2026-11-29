// SQL scope for outlet_equipment aliased as e. Parameters are role, representative, and departments.
export const equipmentScope = `e.tenant_id = 'LASKA'
  AND nullif(btrim(e.store_code), '') IS NOT NULL
  AND (
    $1 IN ('admin', 'manager', 'brand_manager')
    OR ($1 = 'agent' AND lower(btrim(e.agent_name)) = lower(nullif(btrim($2), '')))
    OR ($1 = 'supervisor' AND EXISTS (
      SELECT 1 FROM public.agents a
       WHERE lower(btrim(a.ta)) = lower(btrim(e.agent_name))
         AND btrim(a.department) = ANY($3::text[])
    ))
  )`;

export const equipmentScopeParams = ({ role, representative, department, departments }) => [
  role,
  representative || null,
  (departments?.length ? departments : [department]).filter(Boolean).map(value => value.trim()),
];
