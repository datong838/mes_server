// @ts-nocheck
/**
 * role-position-map.ts —— 岗位 → 25 角色族 的视图层归属（DO NOT EDIT，由脚本生成）
 *
 * 生成：tasknet/治理-后续任务总排期-20261211/04-执行记录/gen-role-map.py
 * 口径：同上目录 `O1-组织岗位映射表.md`（2026-12-12 O1 定版），80 条 = 39 REAL + 41 LEG。
 * 性质：这是**配置**（哪个岗位在页面上算哪个角色族），不是业务数据；不改 position 表任何一行。
 * ROLE-* 见 client/renderer/src/pages/d/roleHome/roleViews.json（25 条 / 11 组）。
 */

export interface RolePositionRow {
  positionId: string;
  code: string;
  name: string;
  tier: 'REAL' | 'LEG';
  roleId: string;   // 'ROLE-01'..'ROLE-25' 或 'NONE'（25 角色确实无对应）
  basis: string;
}

export const ROLE_POSITION_MAP: RolePositionRow[] = [
  // 2026-12-13 用户令：办公室实际有人管派工计划（工作内容即计划员），岗位目录补建「计划员」，
  // 归 ROLE-06（计划员）。两库 position id 不同，各登记一条；build-o1 的 REAL 表也加了同一判定。
  // TODO(债务)：gen-role-map.py 目前因「未分类：REAL CNC」中止（既有问题），本两条为手补，待生成器修好后重生成。
  {positionId:'935fa09c-80f1-4fc2-b97d-2f238c0e524a', code:'POS-计划员', name:'计划员', tier:'REAL', roleId:'ROLE-06', basis:'计划员 → 计划员（实际承担派工计划）· shard_01'},
  {positionId:'6de2b4d6-7001-4d31-9e17-b320924c1135', code:'POS-计划员', name:'计划员', tier:'REAL', roleId:'ROLE-06', basis:'计划员 → 计划员（实际承担派工计划）· 911_probe'},
  // 2026-12-13 用户令：「企业管理」= 最高权限管理岗（相当于总经理/董事长），归 ROLE-25（经营/厂长）。
  {positionId:'aea146f7-cfdd-486b-b0c5-33ceb881a3d1', code:'POS-企业管理', name:'企业管理', tier:'REAL', roleId:'ROLE-25', basis:'企业管理 → 经营/厂长（最高权限）· 911_probe'},
  {positionId:'1d475537-a006-52c0-ba51-37dfeecb002c', code:'1', name:'车间主任', tier:'REAL', roleId:'ROLE-07', basis:'车间主任 → 生产主管（管整个车间）'},
  {positionId:'89476f9a-d549-588c-a086-c9c0a297a2c3', code:'10', name:'技术科副主管', tier:'REAL', roleId:'ROLE-05', basis:'技术科副主管 → 工艺负责人'},
  {positionId:'d42c50a3-2040-5a55-be1a-08dd76604a38', code:'11', name:'技术工程师', tier:'REAL', roleId:'ROLE-05', basis:'技术工程师 → 工艺负责人（技术科，非产品设计）'},
  {positionId:'1b97c59d-d4a1-5d9c-be4c-6c7f170748a4', code:'12', name:'品质科主管', tier:'REAL', roleId:'ROLE-11', basis:'品质科主管 → 质量负责人'},
  {positionId:'caa17d62-ffa0-5926-a757-d7910b768f3e', code:'13', name:'品质科副主管', tier:'REAL', roleId:'ROLE-11', basis:'品质科副主管 → 质量负责人'},
  {positionId:'f794d632-0db4-5dd2-b1d8-ebbabc22f4a7', code:'14', name:'质量工程师', tier:'REAL', roleId:'ROLE-11', basis:'质量工程师 → 质量负责人（体系/判定）'},
  {positionId:'1884dd5e-16dc-56a1-a5da-f17385a6ba2a', code:'15', name:'巡检/出货检/驻厂检', tier:'REAL', roleId:'ROLE-10', basis:'巡检/出货检/驻厂检 → 检验员/化验员'},
  {positionId:'f6d83e4a-5cc6-5455-b0fd-3f317d51243a', code:'16', name:'仓库主管', tier:'REAL', roleId:'ROLE-15', basis:'仓库主管 → 收货员/仓管（25 角色无独立仓储主管）'},
  {positionId:'572a8ef3-00da-5879-b9d4-739ca8fa416e', code:'17', name:'仓库副主管', tier:'REAL', roleId:'ROLE-15', basis:'仓库副主管 → 收货员/仓管'},
  {positionId:'5294878d-7c8a-5a3d-9439-052877c09648', code:'18', name:'仓库管理员/叉车工', tier:'REAL', roleId:'ROLE-15', basis:'仓库管理员/叉车工 → 收货员/仓管'},
  {positionId:'893eae7a-c5cd-5166-bc71-0b8ec32a6ea8', code:'19', name:'行政部经理', tier:'REAL', roleId:'ROLE-20', basis:'行政部经理 → 人事/薪资专员（支撑组；25 角色无行政经理）'},
  {positionId:'967317cf-956e-53f4-b271-953dd18c6fd2', code:'2', name:'车间主管', tier:'REAL', roleId:'ROLE-07', basis:'车间主管 → 生产主管'},
  {positionId:'832e9d9f-3e33-5461-92b0-21153e48be68', code:'20', name:'人力资源主管', tier:'REAL', roleId:'ROLE-20', basis:'人力资源主管 → 人事/薪资专员'},
  {positionId:'297a179f-e7e8-520b-b58d-189bec632eaf', code:'21', name:'人力资源副主管', tier:'REAL', roleId:'ROLE-20', basis:'人力资源副主管 → 人事/薪资专员'},
  {positionId:'3b4629fe-1f49-5d96-8251-7f1c9691833c', code:'22', name:'人事专员/行政专员', tier:'REAL', roleId:'ROLE-20', basis:'人事专员/行政专员 → 人事/薪资专员'},
  {positionId:'cd363bbc-52bd-527c-a27a-c24ad371707b', code:'23', name:'人事助理/行政助理', tier:'REAL', roleId:'ROLE-20', basis:'人事助理/行政助理 → 人事/薪资专员'},
  {positionId:'44a7eb0f-fff7-5a5f-b0b1-26a4da1172c7', code:'24', name:'财务主管', tier:'REAL', roleId:'ROLE-19', basis:'财务主管 → 财务主管/成本会计'},
  {positionId:'ed4fc12d-2d06-5308-9abe-a4455ceb2307', code:'25', name:'财务科副主管', tier:'REAL', roleId:'ROLE-19', basis:'财务科副主管 → 财务主管/成本会计'},
  {positionId:'3159022b-f13e-532b-9bea-14dcbb5df827', code:'26', name:'总帐会计/成本会计', tier:'REAL', roleId:'ROLE-19', basis:'总帐会计/成本会计 → 财务主管/成本会计'},
  {positionId:'7dab03fc-482e-5c0b-91c1-7d344a46f67e', code:'27', name:'会计助理/出纳', tier:'REAL', roleId:'ROLE-18', basis:'会计助理/出纳 → 出纳'},
  {positionId:'5c65981e-843c-5e29-874f-abdece9bd560', code:'28', name:'统计科主管', tier:'REAL', roleId:'NONE', basis:'统计科主管 → 25 角色无统计口；统计是数据汇总，非计划（ROLE-06）职能'},
  {positionId:'2e19108c-88cc-5f6b-bf3e-98e265eabf4f', code:'29', name:'统计科副主管', tier:'REAL', roleId:'NONE', basis:'统计科副主管 → 同上'},
  {positionId:'a3b63931-839f-59bf-998b-a51eef0c01df', code:'3', name:'生产经理', tier:'REAL', roleId:'ROLE-07', basis:'生产经理 → 生产主管（厂级生产负责人）'},
  {positionId:'b3e0696d-6e06-5103-996e-d3cbd2b0bf8f', code:'30', name:'统计专员', tier:'REAL', roleId:'NONE', basis:'统计专员 → 同上'},
  {positionId:'406b46a1-9bba-5762-868e-fc1da837aed4', code:'31', name:'统计文员', tier:'REAL', roleId:'NONE', basis:'统计文员 → 同上'},
  {positionId:'425e157f-ef63-5bcc-9906-2ec0e916cd72', code:'32', name:'业务主管', tier:'REAL', roleId:'ROLE-03', basis:'业务主管 → 销售主管'},
  {positionId:'1bc35b1b-1755-5248-8097-da883d3356cc', code:'33', name:'业务副主管', tier:'REAL', roleId:'ROLE-03', basis:'业务副主管 → 销售主管'},
  {positionId:'fb0cd8b3-99cb-5114-b232-53ee9f9230e5', code:'34', name:'行销/产销专员', tier:'REAL', roleId:'ROLE-01', basis:'行销/产销专员 → 销售业务员'},
  {positionId:'e5a8909a-e192-5744-ad87-e6ad4774a1ae', code:'35', name:'行销/产销助理', tier:'REAL', roleId:'ROLE-02', basis:'行销/产销助理 → 客服跟单（跟单性质）'},
  {positionId:'9ed0ebd5-124f-5481-816a-edcacba6ac0c', code:'36', name:'采购科主管', tier:'REAL', roleId:'ROLE-14', basis:'采购科主管 → 采购主管/委外协调'},
  {positionId:'14dda46b-c672-5c78-a1fb-6cabdf7669ea', code:'37', name:'采购科副主管', tier:'REAL', roleId:'ROLE-14', basis:'采购科副主管 → 采购主管/委外协调'},
  {positionId:'d1bb51c3-ad59-5c0b-9aff-f8a73495f470', code:'38', name:'采购专员', tier:'REAL', roleId:'ROLE-13', basis:'采购专员 → 采购员'},
  {positionId:'ba8f654e-ce8c-546e-8e5f-2ed1dbe08bd5', code:'39', name:'采购助理', tier:'REAL', roleId:'ROLE-13', basis:'采购助理 → 采购员'},
  {positionId:'4e654a31-63c2-55b9-b852-4715c0e1460a', code:'4', name:'总经理', tier:'REAL', roleId:'ROLE-25', basis:'总经理 → 厂长/经营管理'},
  {positionId:'cd9979c5-7c1d-5dcf-b9d1-d6be61694037', code:'5', name:'董事长', tier:'REAL', roleId:'ROLE-25', basis:'董事长 → 厂长/经营管理'},
  {positionId:'77d72cdb-39ec-5467-aa32-d436a33557da', code:'6', name:'车间班长', tier:'REAL', roleId:'ROLE-08', basis:'车间班长 → 班组长'},
  {positionId:'84872368-52ac-5488-a34a-34f295b4440b', code:'7', name:'车间组长', tier:'REAL', roleId:'ROLE-08', basis:'车间组长 → 班组长'},
  {positionId:'db57013f-e1dc-57e2-8e59-a26e1a9ef30d', code:'8', name:'操作工', tier:'REAL', roleId:'ROLE-09', basis:'操作工 → 操作工（896 人，全厂最大单体岗）'},
  {positionId:'e081f07d-9407-59a1-8484-aede5145470b', code:'9', name:'技术科主管', tier:'REAL', roleId:'ROLE-05', basis:'技术科主管 → 工艺负责人'},
  {positionId:'314dbd5e-89c3-5799-b38e-cde276f5afcc', code:'CNC', name:'CNC', tier:'LEG', roleId:'ROLE-09', basis:'工序操作岗 → 操作工'},
  {positionId:'e379d706-b172-5620-a4be-2b671d2a24cf', code:'CNC技术员', name:'CNC技术员', tier:'LEG', roleId:'ROLE-09', basis:'工序操作岗（带技术员后缀，实为机床操作）→ 操作工'},
  {positionId:'76b6a0eb-a246-50f3-9b81-c99c3f70cd8d', code:'LEGACY_DEFAULT_position', name:'LEGACY_DEFAULT_position', tier:'LEG', roleId:'NONE', basis:'纯迁移锚点（无真实岗位语义），不得映射到任何角色'},
  // 2026-12-18 用户令：老 MES 的系统占位账号（工号 system，岗位「MES系统支持」，部门 0299 车间工种/选人分组「系统占位账号」）
  // 改用新增的 ROLE-26「系统运维管理」= 全站功能/页面/业务只读视角（原挂 ROLE-24 系统管理员，仅 3 个治理页，看不到全站）。
  // ROLE-24 视图保留在 roleViews 里，供后续实际承担账号与权限的岗位挂接。
  {positionId:'a94cba8c-3538-5713-9ad2-58a98223c503', code:'MES系统支持', name:'MES系统支持', tier:'LEG', roleId:'ROLE-26', basis:'MES 系统支持 → 系统运维管理（全站功能/页面/业务查看）'},
  {positionId:'03558048-128f-5ae6-999f-902ee38f7b48', code:'主任', name:'主任', tier:'LEG', roleId:'ROLE-07', basis:'主任 → 生产主管（现有系统车间主任）'},
  {positionId:'ddbafea9-4b8c-5807-b073-05f721bd1a99', code:'主机手', name:'主机手', tier:'LEG', roleId:'ROLE-09', basis:'挤压主机手 → 操作工'},
  {positionId:'f21f7f8e-73f5-5904-8310-97bb8b951007', code:'主校直', name:'主校直', tier:'LEG', roleId:'ROLE-09', basis:'校直工序 → 操作工'},
  {positionId:'14511a6c-6a6b-52cf-9cdf-58411c5d7fbc', code:'产销专员', name:'产销专员', tier:'LEG', roleId:'ROLE-01', basis:'产销专员 → 销售业务员'},
  {positionId:'c0028b80-7cc2-5342-9135-e486aad15407', code:'人事专员', name:'人事专员', tier:'LEG', roleId:'ROLE-20', basis:'人事专员 → 人事/薪资专员'},
  {positionId:'af5aa5b2-e690-5dfb-a4ec-b83ae5a0913e', code:'仓库管理员', name:'仓库管理员', tier:'LEG', roleId:'ROLE-15', basis:'仓库管理员 → 收货员/仓管'},
  {positionId:'1219c808-a287-5f22-8f50-688982a70d93', code:'保洁', name:'保洁', tier:'LEG', roleId:'NONE', basis:'保洁 → 25 角色无后勤保洁；不属任何业务链路'},
  {positionId:'ebc72e03-eee6-52c2-bcd8-aaa79d1d26a3', code:'冲压', name:'冲压', tier:'LEG', roleId:'ROLE-09', basis:'工序操作岗 → 操作工'},
  {positionId:'0f570738-b5ef-53e3-b55a-b1e7bf0c7062', code:'出货检验员', name:'出货检验员', tier:'LEG', roleId:'ROLE-10', basis:'出货检验 → 检验员/化验员'},
  {positionId:'7a465cd2-d5d5-57b6-b5ed-e0741945c8e0', code:'制造一科班长', name:'制造一科班长', tier:'LEG', roleId:'ROLE-08', basis:'制造一科班长 → 班组长'},
  {positionId:'acda19dd-cb31-5ea1-8a81-04254f7df431', code:'制造一科组长', name:'制造一科组长', tier:'LEG', roleId:'ROLE-08', basis:'制造一科组长 → 班组长'},
  {positionId:'50424409-c823-5617-8c22-16d1df1273a7', code:'制造三科班长', name:'制造三科班长', tier:'LEG', roleId:'ROLE-08', basis:'制造三科班长 → 班组长'},
  {positionId:'63423bb1-66a4-50fa-8d4c-e528e0741474', code:'制造二科班长', name:'制造二科班长', tier:'LEG', roleId:'ROLE-08', basis:'制造二科班长 → 班组长'},
  {positionId:'6cc60693-c2dc-5c0e-8b40-f21cd3a165ab', code:'制造二科组长', name:'制造二科组长', tier:'LEG', roleId:'ROLE-08', basis:'制造二科组长 → 班组长'},
  {positionId:'6df06a4a-18e1-5328-a8c7-af9fa35040c5', code:'副校直', name:'副校直', tier:'LEG', roleId:'ROLE-09', basis:'校直工序 → 操作工'},
  {positionId:'33fa8a46-0689-5523-80c0-0be83fd4406e', code:'叉车工', name:'叉车工', tier:'LEG', roleId:'ROLE-15', basis:'叉车工 → 收货员/仓管'},
  {positionId:'a3747b70-974c-5540-af81-e0bdae023506', code:'后校直', name:'后校直', tier:'LEG', roleId:'ROLE-09', basis:'校直工序 → 操作工'},
  {positionId:'f6c0526b-7dd1-55a4-9149-d050864b8c28', code:'喷涂组长', name:'喷涂组长', tier:'LEG', roleId:'ROLE-08', basis:'喷涂组长 → 班组长'},
  {positionId:'34d23d24-0c79-575f-9840-8d19f2d98b42', code:'喷粉', name:'喷粉', tier:'LEG', roleId:'ROLE-09', basis:'工序操作岗 → 操作工'},
  {positionId:'131f5aac-2504-5e73-8156-d5e277a23e17', code:'巡检', name:'巡检', tier:'LEG', roleId:'ROLE-10', basis:'巡检 → 检验员/化验员'},
  {positionId:'5abdc339-d6d7-5085-9db5-44b832d477db', code:'总账会计', name:'总账会计', tier:'LEG', roleId:'ROLE-19', basis:'总账会计 → 财务主管/成本会计'},
  {positionId:'50a2499e-2156-547d-870f-f25ff2022612', code:'成品检验', name:'成品检验', tier:'LEG', roleId:'ROLE-10', basis:'成品检验 → 检验员/化验员'},
  {positionId:'53de0680-3c75-5384-94cc-cd9531ef904b', code:'成本会计', name:'成本会计', tier:'LEG', roleId:'ROLE-19', basis:'成本会计 → 财务主管/成本会计'},
  {positionId:'978138d6-2e8a-5fa2-ae51-748a928a4194', code:'打磨', name:'打磨', tier:'LEG', roleId:'ROLE-09', basis:'工序操作岗 → 操作工'},
  {positionId:'0aeee5ba-9b7a-565a-a6d1-4743f77eabe9', code:'抛光', name:'抛光', tier:'LEG', roleId:'ROLE-09', basis:'工序操作岗 → 操作工'},
  {positionId:'05e8159d-c613-51fa-94e4-864c1c8ee697', code:'撕筋', name:'撕筋', tier:'LEG', roleId:'ROLE-09', basis:'工序操作岗 → 操作工'},
  {positionId:'05a040f5-fdb8-581c-a5ab-66e6e91fbda2', code:'整形', name:'整形', tier:'LEG', roleId:'ROLE-09', basis:'工序操作岗 → 操作工'},
  {positionId:'dfee3d6c-9080-5ba6-9baf-7386c34d65f2', code:'模具工', name:'模具工', tier:'LEG', roleId:'ROLE-12', basis:'模具工 → 模具管理员'},
  {positionId:'f6bebe29-2f65-5764-98cd-7c7c2298bad6', code:'生产部经理', name:'生产部经理', tier:'LEG', roleId:'ROLE-07', basis:'生产部经理 → 生产主管'},
  {positionId:'1bd61a1b-1b4e-5122-a357-2c74126eef9f', code:'皇田驻厂', name:'皇田驻厂', tier:'LEG', roleId:'ROLE-10', basis:'驻厂检 → 检验员/化验员'},
  {positionId:'79f5e84e-3f93-50d0-a47c-500d2d25cc7a', code:'磨筋', name:'磨筋', tier:'LEG', roleId:'ROLE-09', basis:'工序操作岗 → 操作工'},
  {positionId:'0f5b4e16-fcb0-5fee-adbb-6db71d60cd85', code:'精切', name:'精切', tier:'LEG', roleId:'ROLE-09', basis:'工序操作岗 → 操作工'},
  {positionId:'04fccc6c-125a-532e-881e-b25d6cce990d', code:'行政助理', name:'行政助理', tier:'LEG', roleId:'ROLE-20', basis:'行政助理 → 人事/薪资专员'},
  {positionId:'1b605363-d627-514a-8197-7f72bdc38562', code:'行销助理', name:'行销助理', tier:'LEG', roleId:'ROLE-02', basis:'行销助理 → 客服跟单'},
  {positionId:'4ca0fa7d-6b26-5a5c-94e6-e32852b41cee', code:'钻孔', name:'钻孔', tier:'LEG', roleId:'ROLE-09', basis:'工序操作岗 → 操作工'},
  {positionId:'ded46f0f-7972-5e15-a61a-0f6e1557b09b', code:'门卫', name:'门卫', tier:'LEG', roleId:'NONE', basis:'门卫 → 25 角色无安保门卫'},
  {positionId:'60ea7a17-a808-5968-abc6-80f11aa83b0d', code:'项目工程师', name:'项目工程师', tier:'LEG', roleId:'ROLE-04', basis:'项目工程师 → 产品工程师（客户项目）'},
];

/** 角色族 → 岗位 id 列表（NONE 不参与角色视图） */
export function positionIdsByRole(roleId: string): string[] {
  return ROLE_POSITION_MAP.filter((r) => r.roleId === roleId).map((r) => r.positionId);
}

/** 反查：岗位 id → 角色 id */
export const ROLE_BY_POSITION = new Map(ROLE_POSITION_MAP.map((r) => [r.positionId, r.roleId]));
