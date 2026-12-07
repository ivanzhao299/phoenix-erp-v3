import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import type request = require('supertest');

// Called by the real-guard suite in its disposable schema. All identities and memberships are synthetic.
export async function verifyFarmManagerRoleScope({db,http,admin,password,passwordHash,future}:{
  db:DataSource; http:ReturnType<typeof request>; admin:string; password:string; passwordHash:string; future:string;
}) {
  const farmRole='ROLE_FARM_MGR', factoryRole='ROLE_FACTORY_MGR', set='PSET_EGG_FARM_APPLY';
  const registry='/api/sys/menu-registry', base='/api/product-master/egg-sources';
  const apply=['V','C','E'], all=[...apply,'A'];
  const x={company:'COMP-LAO-XINGCHI',farm:'FARM-XC',site:'SITE-DONGPENG-LAYER',house:'HOUSE-XC',
    maker:'linhong',manager:'songlei',makerId:41,managerId:43};
  const b={company:'COMP-LAO-AGRI',farm:'FARM-AG',site:'SITE-MENGSAI-LAYER',house:'HOUSE-AG',
    maker:'songmingguang',manager:'agri-manager',makerId:42,managerId:44};
  await db.query("INSERT INTO sys_role(role_id,role_code,status,approval_level) VALUES (41,$1,'ACTIVE',1),(42,$2,'ACTIVE',1)",[farmRole,factoryRole]);
  for (const org of [x,b]) {
    await db.query("INSERT INTO sys_organizations(org_code,company_code,org_type,status) VALUES($1,$1,'COMPANY','ACTIVE')",[org.company]);
    await db.query("INSERT INTO brd_farms(farm_code,company_code,mapped_site_code,status) VALUES($1,$2,$3,'ACTIVE')",[org.farm,org.company,org.site]);
    await db.query("INSERT INTO brd_houses(house_code,farm_code,status,house_type) VALUES($1,$2,'ACTIVE','LAYER')",[org.house,org.farm]);
    await db.query(`INSERT INTO md_egg_source_profiles(profile_code,company_code,farm_code,site_code,house_code,product_mode,effective_date)
      VALUES ($1,$2,$3,$4,$5,'STANDARD',current_date-1)`,['PROFILE-'+org.house,org.company,org.farm,org.site,org.house]);
    await db.query("INSERT INTO md_sku_org_scope(sku_code,scope_type,scope_code) VALUES('SKU-GRADE_1','COMPANY',$1)",[org.company]);
    await db.query(`INSERT INTO sys_user(user_id,real_name,username,password_hash,locale)
      VALUES ($1,$2,$2,$5,'zh-CN'),($3,$4,$4,$5,'zh-CN')`,[org.makerId,org.maker,org.managerId,org.manager,passwordHash]);
    await db.query("INSERT INTO sys_user_role(user_id,role_id,is_visible) VALUES ($1,41,true),($2,42,true)",[org.makerId,org.managerId]);
    await db.query(`INSERT INTO sys_user_orgs(user_id,org_id,is_primary,data_scope_level)
      SELECT u.user_id,o.id,true,'COMPANY' FROM sys_organizations o CROSS JOIN sys_user u
      WHERE o.org_code=$1 AND u.user_id IN ($2,$3)`,[org.company,org.makerId,org.managerId]);
  }

  const legacyHouse='HOUSE-XC-V1', warehouse='LPH_DP_EGG_FARM';
  await db.query("INSERT INTO brd_houses(house_code,farm_code,status,house_type) VALUES($1,$2,'ACTIVE','LAYER')",[legacyHouse,x.farm]);
  await db.query("INSERT INTO wms_warehouses(warehouse_code,company_code,site_code,status,domain) VALUES($1,$2,$3,'ACTIVE','OPERATIONAL')",[warehouse,x.company,x.site]);
  await db.query("INSERT INTO sys_user_warehouse_scopes(user_id,warehouse_code) VALUES($1,$2)",[x.makerId,warehouse]);
  await db.transaction(async m=>{
    await m.query("SELECT set_config('phoenix.egg_source_role_editor','1',true)");
    await m.query(`INSERT INTO sys_role_menu_permission(role_id,menu_id,perm_codes,scope_type,scope_value)
      SELECT 41,menu_id,'V,E','WAREHOUSE',$1 FROM sys_menu WHERE menu_code='MENU_MD_EGG_SOURCE'`,[warehouse]);
  });

  const role='role/'+farmRole, managerRole='role/'+factoryRole, permissionSet='set/'+set;
  const grantPath=(subject:string)=>registry+'/egg-source-organization-grants/'+subject;
  const standardPath=(subject:string)=>registry+'/egg-source-standard-grants/'+subject;
  const read=async(subject:string)=>(await http.get(grantPath(subject)).auth(admin,{type:'bearer'}).expect(200)).body.data;
  async function preview(subject:string,actions:string[]) {
    const current=await read(subject);
    return (await http.post(standardPath(subject)+'/preview').auth(admin,{type:'bearer'})
      .send({actions,expectedDigest:current.standardDigest}).expect(201)).body.data;
  }
  function save(subject:string,actions:string[],digest:string) {
    return http.put(standardPath(subject)).auth(admin,{type:'bearer'}).send({actions,expectedDigest:digest,reason:'Fixture role scope verification'}).expect(200);
  }
  const inspect=async(username:string,house:string)=>(await http.get(registry+'/egg-source-house-access')
    .auth(admin,{type:'bearer'}).query({username,house}).expect(200)).body.data;
  const login=async(username:string)=>(await http.post('/api/auth/login').send({username,password}).expect(200)).body.token;
  const draft=(token:string,houseCode:string,contractVersion:number,warehouseCode?:string)=>http.post(base+'/changes')
    .auth(token,{type:'bearer'}).send({houseCode,contractVersion,warehouseCode,actionKey:randomUUID(),effectiveDate:future,
      reason:'Isolated farm manager application',targetClass:'RED',requirements:[{gradeCode:'GRADE_1',specCode:'LOOSE'}]});

  await http.put(grantPath(role)).auth(admin,{type:'bearer'}).send({expectedDigest:(await read(role)).digest,
    reason:'Historical company grant',rows:[{scope_type:'COMPANY',scope_code:x.company,actions:all}]}).expect(200);
  await save(role,all,(await preview(role,all)).digest);
  await save(managerRole,all,(await preview(managerRole,all)).digest);
  expect((await inspect(x.maker,x.house)).actions).toEqual(all);
  expect((await inspect(b.maker,b.house)).actions).toEqual([]);
  const originalLegacy=(await inspect(x.maker,legacyHouse)).legacy;
  expect(originalLegacy.warehouses).toContainEqual(expect.objectContaining({code:warehouse,actions:['V','E']}));
  const oldSession=await login(x.maker);
  const oldDraft=(await draft(oldSession,legacyHouse,1,warehouse).expect(201)).body.data;
  const oldDoc=base+'/changes/'+oldDraft.id;

  const binding='/api/permission-sets/'+set+'/roles/'+farmRole;
  await http.post('/api/permission-sets/configuration').auth(admin,{type:'bearer'})
    .send({set_code:set,set_name_zh:'养殖场长 · 蛋品来源',items:[]}).expect(201);
  await http.post(binding).auth(admin,{type:'bearer'}).expect(201);
  const impact=await preview(permissionSet,apply);
  expect(impact.accounts).toBe(2);
  expect(impact.changes).toEqual([{username:b.maker,companyCode:b.company,houseCode:b.house,before:[],after:apply}]);
  await save(permissionSet,apply,impact.digest);
  expect((await read(role)).inherited).toEqual([expect.objectContaining({set_code:set,set_name_zh:'养殖场长 · 蛋品来源',
    scope_type:'OWNER',actions:expect.arrayContaining(apply)})]);

  // The original approval grant is company-specific. The new set only carries application actions.
  expect((await preview(role,[])).changes).toContainEqual({username:x.maker,companyCode:x.company,houseCode:x.house,before:all,after:apply});
  const keepApproval=await preview(role,['A']);
  expect(keepApproval.changes).toEqual([]);
  await save(role,['A'],keepApproval.digest);
  for (const [own,other] of [[x,b],[b,x]]) {
    const actual=await inspect(own.maker,own.house);
    expect(actual.actions).toEqual(own===x?all:apply);
    for (const action of apply) expect(actual.origins).toContainEqual({action,source:{subject:'set',code:set,retained:false,scopeType:'OWNER',scopeCode:null}});
    expect((await inspect(own.manager,own.house)).origins).toEqual(all.map(action=>({action,source:{
      subject:'role',code:factoryRole,retained:false,scopeType:'OWNER',scopeCode:null}})));
    expect((await inspect(own.maker,other.house)).actions).toEqual([]);
    expect((await inspect(own.manager,other.house)).actions).toEqual([]);

    const readiness=async(reviewer:string)=>(await http.get(registry+'/egg-source-house-rollout-readiness')
      .auth(admin,{type:'bearer'}).query({maker:own.maker,reviewer,house:own.house}).expect(200)).body.data;
    expect((await readiness('egg-fixture-26')).reviewer.eligibleAccount).toBe(false);
    const ready=await readiness(own.manager);
    expect(ready.ready).toBe(true);
    await http.put(registry+'/egg-source-house-rollouts/'+own.house).auth(admin,{type:'bearer'}).send({
      requestId:randomUUID(),expectedEnabled:null,expectedRevision:null,companyCode:own.company,enabled:true,
      reason:'Isolated two-company acceptance',maker:own.maker,reviewer:own.manager,readinessDigest:ready.digest}).expect(200);
  }

  await draft(oldSession,x.house,2).expect(401);
  for (const [own,other] of [[x,b],[b,x]]) {
    const token=await login(own.maker);
    await draft(token,other.house,2).expect(403);
    const opened=(await draft(token,own.house,2).expect(201)).body.data;
    const doc=base+'/changes/'+opened.id;
    await http.post(doc+'/actions/submit').auth(token,{type:'bearer'})
      .send({contractVersion:2,actionKey:randomUUID(),version:1}).expect(201);
    const manager=await login(own.manager);
    const review=(await http.get(doc).auth(manager,{type:'bearer'}).expect(200)).body.data;
    expect(review.allowedActions).toContain('approve');
    await http.post(doc+'/reviews/reject').auth(manager,{type:'bearer'})
      .send({contractVersion:2,version:2,actionKey:randomUUID(),reason:'Independent fixture review'}).expect(201);
    await http.get(base+'/workspace').auth(manager,{type:'bearer'}).query({houseCode:other.house}).expect(403);
    await http.get(oldDoc).auth(manager,{type:'bearer'}).expect(404);
    if (own===x) {
      expect((await inspect(x.maker,legacyHouse)).legacy).toEqual(originalLegacy);
      await http.post(oldDoc+'/actions/submit').auth(token,{type:'bearer'})
        .send({contractVersion:1,version:1,actionKey:randomUUID()}).expect(201);
    } else {
      await http.get(oldDoc).auth(token,{type:'bearer'}).expect(404);
    }
  }

  await http.delete(binding).auth(admin,{type:'bearer'}).expect(200);
  for (const org of [x,b]) {
    expect((await inspect(org.maker,org.house)).actions).toEqual([]);
    expect((await inspect(org.manager,org.house)).actions).toEqual(all);
  }
}
