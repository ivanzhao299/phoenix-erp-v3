'use client';

import { firstSite } from '@/lib/first-site';
import ProductionReportForm from '@/components/breeding/ProductionReportForm';
import { useState, useEffect, useRef, useCallback, Fragment, useMemo } from 'react';
import { useSearchParams } from 'next/navigation';
import u from "@/styles/uix-utils.module.css";
interface DailyReport {
  id?:number;
  [key: string]: unknown;
  date?: unknown;
  house?: unknown;
  houseName?: unknown;
  eggs?: unknown;
  dirtyEggs?: unknown;
  brokenEggs?: unknown;
  deaths?: unknown;
  elimination?: unknown; // 淘汰数（主动淘汰，非自然死亡）
  cullingReason?: unknown; // 淘汰原因
  feedKg?: unknown;
  waterL?: unknown;
  temp?: unknown;
  humidity?: unknown;
  remark?: unknown;
}
import PageHeader from '@/components/PageHeader';
import request from '@/lib/api-client';
import { useCrud } from '@/hooks/useCrud';
import { usePermission } from '@/hooks/usePermission';
import { useToast } from '@/contexts/ToastContext';
import { useDialog } from '@/contexts/DialogContext';
import { useLanguage } from '@/contexts/LanguageContext';
import { Save, Cpu, CheckCircle, X as XIcon } from 'lucide-react';
import s from '@/components/ui/admin-ui.module.css';
import { primaryActionButton, secondaryActionButton } from '@/components/design-system/cockpit-styles';
import { HouseSelector } from '@/components/shared-selectors/MasterDataSelectors'; // G4-E 鸡舍主数据
import { useEggSourceProfile, varietyShortLabel } from '@/hooks/useEggSourceProfile';
import { SourceProfileBanner } from '@/components/breeding/SourceProfileBanner';
import { useDictOptions } from '@/hooks/useDictOptions';
import DictSelect from '@/components/shared-selectors/DictSelect'; // G19-A 死亡/淘汰原因字典化
import { useProductGrades } from '@/hooks/useProductGrades'; // G14 分级录入（8 档制终态）
import { ModalV2 } from '@/components/design-system/dialogs/ModalV2';
import { DailyGradeDetails } from '@/components/breeding/DailyGradeDetails';
import { DailyReportExport } from '@/components/breeding/DailyReportExport';
import {
  cullingReasonLabel,
  dailyReportEggTotal,
  dailyReportInboundIdempotencyKey,
  gradeQuantityTotal,
  hasDailyReportInput,
  isDailyReportHouseMissing,
} from '@/lib/breeding-daily';
import { readProductionInboundResult } from '@/lib/production-inbound-result';
import { GradeQuantityInput } from '@/components/breeding/GradeQuantityInput';

// 纯数字输入列（分前后两段，中间插入淘汰数+淘汰原因）
const FIELDS_A = ['eggs', 'dirtyEggs', 'brokenEggs', 'deaths'] as const;
const FIELDS_B = ['feedKg', 'waterL', 'selfUse', 'temp', 'humidity'] as const;
const mkRow = (id: number, shift: string) => ({
  id,
  shift,
  eggs: '',
  dirtyEggs: '',
  brokenEggs: '',
  deaths: '',
  mortalityReason: '',   // G19-A 死亡原因（DictSelect BRD_MORTALITY_REASON）
  elimination: '',
  elimReason: '',
  // 手机端 mortality 写入的字段
  feedKg: '',
  waterL: '',
  selfUse: '',  // G9：自用蛋数（孟赛 Excel 实有列）
  temp: '',
  humidity: '',
  remark: '',
  // G14：按等级分解的产蛋数量（可选；填了则提交时携带 eggs_by_grade JSON）
  gradeQty: {} as Record<string, string>,
});
export default function DailyPage() {
  return firstSite ? <PilotDailyPage /> : <StandardDailyPage />;
}

function PilotDailyPage() {
  const { user } = usePermission('MENU_FARM_DAILY');
  return <ProductionReportForm desktop key={String(user.userId ?? user.id ?? user.username ?? '')} />;
}

function StandardDailyPage() {
  const {user={}}=usePermission('MENU_FARM_DAILY');
  return <DailyEntry key={String(user.userId??user.id??user.username??'')}/>;
}
function DailyEntry(){
  const lifecycle=usePermission('MENU_FARM_DATA'),lifecycleCreate=usePermission('MENU_FLOCK_CREATE');
  const lifecycleCorrection=usePermission('MENU_FLOCK_REPORT');
  const canRecordMortality=lifecycle.canView&&lifecycleCreate.canEdit;
  const canCorrect=canRecordMortality&&lifecycleCorrection.canApprove;
  const writing=useRef(false),selection=useRef(0);
  const [posting,setPosting]=useState(false);
  const API_BASE = process.env.NEXT_PUBLIC_API_BASE || '';
  const toast = useToast();
  const {
    showConfirm
  } = useDialog();
  // G23-B：can(role[]) → PBAC（menu+op）；保留 can 兼容性
  const {
    can, canCreate, canEdit
  } = usePermission('MENU_FARM_DAILY');
  const {
    t
  } = useLanguage();
  const today = new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Singapore'}).format(new Date());
  const historyRef = useRef<HTMLHeadingElement>(null);
  const formRef = useRef<HTMLDivElement>(null);

  // /daily-work?action=create / mortality 接入：mount 后自动滚到表单 + 提示
  const sp = useSearchParams();
  useEffect(() => {
    const action = sp.get('action');
    if (action === 'create' || action === 'mortality') {
      setTimeout(() => {
        formRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        toast.success(action === 'mortality' ? t('ui.已定位到死淘登记表单', '已定位到死淘登记表单') : t('ui.已定位到日报录入表单', '已定位到日报录入表单'));
      }, 300);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // G14：表头分两行 — 第一行业务核心 6 列，第二行次要 5 列
  const HEADS_ROW1 = [t('ui.班次', '班次'), t('ui.产蛋数(枚)', '产蛋数(枚)'), `🟡${t('ui.脏蛋(枚)', '脏蛋(枚)')}`, `🔴${t('ui.破损蛋(枚)', '破损蛋(枚)')}`, t('ui.死亡(羽)', '死亡(羽)'), t('ui.淘汰(羽)', '淘汰(羽)'), t('ui.淘汰原因', '淘汰原因'), t('ui.9 档分级', '分级')];
  const HEADS_ROW2 = [t('ui.饲料(kg)', '饲料(kg)'), t('ui.用水(L)', '用水(L)'), t('ui.自用蛋(枚)', '自用蛋(枚)'), t('ui.温度(℃)', '温度(℃)'), t('ui.湿度(%)', '湿度(%)'), `${t('common.remark', '备注')}...`];
  const {
    fetchRecords: fetchHouses
  } = useCrud('brd_houses');
  const {
    fetchRecords: fetchFlocks
  } = useCrud('brd_flocks');
  const { fetchRecords } = useCrud('brd_daily_logs');
  const [houses, setHouses] = useState<{
    code: string;
    label: string;
  }[]>([]);
  const [selectedHouse, setSelectedHouse] = useState('');
  const [occupancy, setOccupancy] = useState<{
    context: { house: string; date: string }; managed: boolean | null; confirmed: boolean; currentQty: number; flockNo?: string; reviewRequired?: boolean;
  } | null>(null);
  // Entry defaults must not silently hide authorized historical records.
  const [historyHouse, setHistoryHouse] = useState(() => sp.get('historyHouse') || '');
  const [historyDate, setHistoryDate] = useState(() => sp.get('historyDate') || '');
  const [historyShift, setHistoryShift] = useState(() => sp.get('historyShift') || '');
  const [historyPage, setHistoryPage] = useState(0);
  const [hasNextHistory, setHasNextHistory] = useState(false);
  const [historyStatus, setHistoryStatus] = useState<'loading'|'failed'|'ready'>('loading');
  useEffect(() => {
    // Keep a saved/backdated report addressable across refresh and login return.
    const url = new URL(window.location.href);
    if (historyHouse) url.searchParams.set('historyHouse', historyHouse);
    else url.searchParams.delete('historyHouse');
    if (historyDate) url.searchParams.set('historyDate', historyDate);
    else url.searchParams.delete('historyDate');
    if (historyShift) url.searchParams.set('historyShift', historyShift);
    else url.searchParams.delete('historyShift');
    window.history.replaceState(window.history.state, '', url);
  }, [historyHouse, historyDate, historyShift]);
  const [farmCodeByHouse, setFarmCodeByHouse] = useState<Record<string, string>>({});
  const [formDate, setFormDate] = useState(today);
  // A result belongs to one selection, including when returning to an earlier house/day.
  const occupancyContext = useMemo(() => ({ house: selectedHouse, date: formDate }), [selectedHouse, formDate]);
  const verifiedOccupancy = occupancy?.context === occupancyContext ? occupancy : null;
  const managedHouse = verifiedOccupancy?.managed ?? null;
  const confirmedDaily = verifiedOccupancy?.confirmed ?? false;
  const currentQty = verifiedOccupancy?.currentQty ?? 0;
  const { codeMap: cullingReasonCodeMap } = useDictOptions('BRD_CULLING_REASON');
  // Unactivated houses retain daily entry; official houses may select approved report shifts.
  const [rows, setRows] = useState([mkRow(1, 'DAILY')]);
  const deathsInput = useRef<HTMLInputElement>(null);
  const eliminationInput = useRef<HTMLInputElement>(null);
  const [submitted, setSubmitted] = useState(false);
  const [approved, setApproved] = useState(false);
  const [reports, setReports] = useState<DailyReport[]>([]);
  const [deviceHint, setDeviceHint] = useState<Record<string, string> | null>(null);
  const [generating, setGenerating] = useState(false);
  const [genResult, setGenResult] = useState<any>(null);
  // G16：设备一键填入 — 选时点（默认 17:00 集蛋后）
  const [showGenModal, setShowGenModal] = useState(false);
  const [genHour, setGenHour] = useState<number | ''>(17);
  // G14：当前舍存栏（拉自 brd_flocks.current_qty）+ 分级 modal
  const { grades: productGrades } = useProductGrades();
  // 鸡舍来源档案：东鹏 VARIANT 舍（红/粉壳）在录入区明示品种，孟赛 STANDARD 走普通分级。
  const { profile: sourceProfile, loading: sourceProfileLoading, error: profileError } = useEggSourceProfile(selectedHouse, formDate);
  const varietyShort = varietyShortLabel(sourceProfile);
  const [formalContext,setFormalContext]=useState<{context:typeof occupancyContext;state:string;firstProductionDate:string|null}|null>(null);
  const [revision,setRevision]=useState(0);
  const sourceCompany=sourceProfile?.companyCode;
  useEffect(()=>{
    const controller=new AbortController(),options={signal:controller.signal,silent:true};
    if(!selectedHouse||sourceProfileLoading)return;
    async function read(){
      let companyCode=sourceCompany;
      if(!companyCode){
        type Owner={houseCode:string;companyCode:string};
        const houses=await request<Owner[]|{data:Owner[]}>('/lookup/houses',options);
        companyCode=(Array.isArray(houses)?houses:houses.data)?.find(h=>h.houseCode===selectedHouse)?.companyCode;
      }
      if(!companyCode)throw Error();
      const data=await request<{state:string;firstProductionDate:string|null}>(`/v2/inventory/production-inbound-documents/context?${new URLSearchParams({companyCode,houseCode:selectedHouse})}`,options);
      if(!controller.signal.aborted)setFormalContext({context:occupancyContext,...data});
    }
    read().catch(()=>{if(!controller.signal.aborted)setFormalContext({context:occupancyContext,state:'UNKNOWN',firstProductionDate:null});});
    return()=>controller.abort();
  },[sourceCompany,sourceProfileLoading,occupancyContext,selectedHouse,revision]);
  const context=formalContext?.context===occupancyContext?formalContext:null;
  const archived=!!context?.firstProductionDate&&formDate<context.firstProductionDate;
  const officialReport=context?.state==='ACTIVE'&&!archived;
  const allowReport=!archived&&(officialReport||context?.state==='OFF');
  const reasonKey=archived?'productionJobs.archived':context?.state==='SUSPENDED'?'productionInstallments.suspended':context?.state==='FENCED'?'productionJobs.fenced':'productionJobs.unverified';
  const lifecycleHref=(kind:string,id?:number,house=selectedHouse,date=formDate)=>`/breeding/flock-lifecycle?${new URLSearchParams({kind,houseCode:house,date,...(id?{dailyLogId:String(id)}:{})})}`;
  function resetEntry(){selection.current++;setRows([mkRow(1,'DAILY')]);setDeviceHint(null);setGenResult(null);setSubmitted(false);}

  const historyRequest = useRef(0);
  const loadData = useCallback(async () => {
    const generation = ++historyRequest.current;
    setHistoryStatus('loading');
    // Filter before the API's page limit; another house cannot crowd this one out.
    const shiftValues = historyShift === 'AM' ? ['AM', '早班']
      : historyShift === 'PM' ? ['PM', '晚班'] : historyShift === 'DAILY' ? ['DAILY', 'ALL'] : historyShift;
    const [data, allHouses] = await Promise.all([fetchRecords({
      ...(historyHouse ? { house_code: historyHouse } : {}),
      ...(historyDate ? { log_date: historyDate } : {}),
      ...(shiftValues ? { shift: shiftValues } : {}),
      limit: 31, offset: historyPage * 30,
    }), fetchHouses()]);
    if (generation !== historyRequest.current) return;
    if (!Array.isArray(data)) {
      setReports([]);
      setHasNextHistory(false);
      setHistoryStatus('failed');
      return;
    }
    setHasNextHistory(data.length > 30);
    setHistoryStatus('ready');
    const houseNameMap: Record<string, string> = {};
    (allHouses || []).forEach((h: Record<string, unknown>) => {
      if (h.house_code) houseNameMap[h.house_code as string] = h.house_name as string || h.house_code as string;
      if (h.house_no) houseNameMap[h.house_no as string] = h.house_name as string || h.house_no as string;
    });
    setReports((data as Record<string, unknown>[]).slice().reverse().slice(0, 30).map(d => ({
      id:Number(d.id),date: d.log_date,shift: d.shift,
      house: d.house_code || d.flock_no || '—',
      houseName: houseNameMap[d.house_code as string] || houseNameMap[d.flock_no as string] || d.house_code || '—',
      eggs: d.eggs_produced || 0,
      eggsByGrade: d.eggs_by_grade,
      dirtyEggs: d.dirty_eggs || 0,
      brokenEggs: d.broken_eggs || 0,
      deaths: d.mortality_qty || 0,
      mortalityReason: d.mortality_reason || '',   // G19-A
      elimination: d.elimination_qty || 0,
      // 手机端 mortality 写入
      cullingReason: d.culling_reason || '',
      // 手机端 mortality 写入
      feedKg: d.feed_consumed ?? '',
      waterL: d.water_consumed ?? '',
      temp: d.temp ?? null,
      humidity: d.humidity ?? null,
      remark: d.note || ''
    })));
  }, [fetchRecords, fetchHouses, historyHouse, historyDate, historyPage, historyShift]);
  useEffect(() => {
    Promise.all([fetchHouses(), fetchFlocks()]).then(([houses, flocks]: [Record<string, unknown>[], Record<string, unknown>[]]) => {
      const fromHouses = (houses || []).filter((h: Record<string, unknown>) => h.house_code || h.house_no);
      const fcmap: Record<string, string> = {};
      (houses || []).forEach((h: Record<string, unknown>) => {
        if (h.house_code) fcmap[h.house_code as string] = h.farm_code as string || '';
      });
      setFarmCodeByHouse(fcmap);
      const houseList = fromHouses.length > 0 ? fromHouses.map((h: Record<string, unknown>) => ({
        code: (h.house_code || h.house_no) as string,
        label: (h.house_name || h.house_code || h.house_no) as string
      })) : (flocks || []).filter(f=>f.house_code).map((f: Record<string, unknown>) => ({
        code: f.house_code as string,
        label: f.house_code ? `${f.house_code}${f.farm_name ? ' · ' + f.farm_name : ''}` : f.flock_no as string
      }));
      setHouses(houseList);
      // G13：admin/全局用户默认"全部鸡舍"（空字符串=全部），业务录入用户默认选第一个
      // 让初始数据可被 admin/CEO 等全局视角直接看到，无需手动切换
      const userStore = (typeof window !== 'undefined' ? JSON.parse(sessionStorage.getItem('phoenix_user') || '{}')?.storeCode : '') || '';
      const isGlobalUser = userStore === 'ALL' || userStore.startsWith('ORG-GROUP');
      setSelectedHouse(isGlobalUser ? '' : (houseList[0]?.code || ''));
    }).catch(() => {});
  }, []);
  useEffect(() => {
    loadData();
  }, [loadData]);
  // Business-day occupancy and event balance remain valid across transfers/closure.
  useEffect(()=>{
    let alive=true;
    if (!occupancyContext.house) return;
    const token=sessionStorage.getItem('phoenix_token');
    fetch(`${API_BASE}/api/v3/farm/daily-hen-report?date=${encodeURIComponent(occupancyContext.date)}`,{headers:token?{Authorization:`Bearer ${token}`}:{}})
      .then(async r=>{if(!r.ok)throw new Error('日报占栏无法核实');return r.json();}).then(data=>{
        if(!alive)return;
        const candidates=(data.rows??[]).filter((r:{house_code:string;entry_candidate?:boolean})=>
          r.house_code===occupancyContext.house && r.entry_candidate!==false);
        const managed=candidates.filter((r:{occupancy_id?:string})=>r.occupancy_id);
        const matches=managed.length?managed:candidates;
        if(matches.length!==1 || matches[0].entry_verified===false){
          setOccupancy({context:occupancyContext,managed:null,confirmed:false,currentQty:0,reviewRequired:true});
          return;
        }
        const r=matches[0];
        setOccupancy({context:occupancyContext,managed:!!r?.occupancy_id,flockNo:r.flock_no,confirmed:!!r?.has_daily_log,currentQty:Number(r?.current_qty??0)});
      }).catch(()=>{if(alive)setOccupancy(null);});
    return()=>{alive=false;};
  },[occupancyContext,API_BASE]);
  useEffect(() => {
    if (!selectedHouse || formDate !== today) return;
    const turn=selection.current;
    const token = typeof window !== 'undefined' ? sessionStorage.getItem('phoenix_token') : '';
    fetch(`${API_BASE}/api/v3/iot/devices/${selectedHouse}/overview`, {
      headers: token ? {
        Authorization: `Bearer ${token}`
      } : {}
    }).then(r => r.ok ? r.json() : null).then(res => {
      if(turn!==selection.current)return;
      const snap = res?.data?.sensors;
      if (!Array.isArray(snap) || !snap.length) {
        setDeviceHint(null);
        return;
      }
      const hint: Record<string, string> = {};
      const businessDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Singapore' });
      for (const sample of snap) {
        const collectedAt = Number(sample?.collect_time);
        if (!Number.isFinite(collectedAt) || collectedAt <= 0 || collectedAt > Date.now()
          || businessDay.format(new Date(collectedAt)) !== formDate || sample.value == null || sample.value === '') continue;
        const value = Number(sample.value);
        if (!Number.isFinite(value)) continue;
        if (String(sample.property_code) === '2001') hint.temp = value.toFixed(1);
        if (String(sample.property_code) === '2083') hint.humidity = value.toFixed(0);
      }
      // A realtime cumulative counter is not a daily consumption measurement. Use the dated generation action for actual advice.
      if (Object.keys(hint).length) {
        setDeviceHint(hint);
        setRows(prev => prev.map(r => ({
          ...r,
          temp: !r.temp && hint.temp ? hint.temp : r.temp,
          humidity: !r.humidity && hint.humidity ? hint.humidity : r.humidity
        })));
      } else {
        setDeviceHint(null);
      }
    }).catch(() => { if (turn === selection.current) setDeviceHint(null); });
  }, [API_BASE, selectedHouse, formDate, today]);
  const updateRow = (id: number, field: string, val: string) => setRows(previous => previous.map(r => r.id === id ? {
    ...r,
    [field]: val
  } : r));
  // G14：分级 sum 计算
  const gradeSumOf = gradeQuantityTotal;

  const handleSubmit = async () => {
    if (isDailyReportHouseMissing(selectedHouse)) {
      toast.error(t('ui.请先选择鸡舍后再提交', '请先选择鸡舍后再提交'));
      return;
    }
    if(writing.current)return;
    if(!allowReport){toast.error(t(reasonKey));return;}
    if(managedHouse===null){toast.error('占栏来源尚未核实，请刷新后再提交');return;}
    // Read the visible controls at the submit boundary, even before a pending render commits.
    const row = { ...rows[0],
      deaths: managedHouse ? '' : deathsInput.current?.value ?? rows[0].deaths,
      elimination: managedHouse ? '' : eliminationInput.current?.value ?? rows[0].elimination,
    };
    if ([row.deaths, row.elimination].some(value => value !== '' && (!Number.isFinite(Number(value)) || Number(value) < 0))) {
      toast.error(t('breeding.daily.mortalityNonNegative', '死淘数量必须为非负数'));return;
    }
    if(officialReport&&(!productGrades.length||productGrades.some(g=>(g.stock_managed??g.is_storable)!==false&&(row.gradeQty[g.grade_code]===undefined||row.gradeQty[g.grade_code]==='')))){
      toast.error(t('productionReports.instructions','请明确填写全部分级，未产档位请填0'));return;
    }
    const hasData = hasDailyReportInput({ ...row, eggs: gradeSumOf(row.gradeQty) });
    if (!hasData&&!officialReport) {
      toast.error(t('ui.请至少录入一项数据（产蛋数、死淘或饲料用量）后再提交', '请至少录入一项数据（产蛋数、死淘或饲料用量）后再提交'));
      return;
    }
    const invalidGrade = Object.values(row.gradeQty || {}).some(value => value !== '' && (!Number.isSafeInteger(Number(value)) || Number(value) < 0));
    if (invalidGrade) {
      toast.error(t('breeding.daily.gradeIntegerRequired', '分级数量必须为非负整数'));
      return;
    }
    const token = typeof window !== 'undefined' ? sessionStorage.getItem('phoenix_token') : '';
    const user = JSON.parse(typeof window !== 'undefined' ? sessionStorage.getItem('phoenix_user') || '{}' : '{}');
    const eggsByGrade = Object.fromEntries(Object.entries(row.gradeQty).filter(([, value]) => officialReport?value!=='':Number(value)>0).map(([code, value]) => [code, Number(value)]));
    const payload: Record<string, unknown> = {
      ...(officialReport ? { shift: row.shift } : {}),
      house_code: selectedHouse, flock_no: verifiedOccupancy?.flockNo,
      farm_code: farmCodeByHouse[selectedHouse] || '', log_date: formDate,
      feed_consumed: row.feedKg===''||row.feedKg==null?null:Number(row.feedKg), water_consumed:row.waterL===''||row.waterL==null?null:Number(row.waterL),
      mortality_qty: Number(row.deaths) || 0, mortality_reason: row.mortalityReason || null,
      elimination_qty: Number(row.elimination) || 0, culling_reason: row.elimReason || null,
      temp: row.temp === '' ? null : Number(row.temp),
      humidity: row.humidity === '' ? null : Number(row.humidity),
      note: row.remark,
      operator: user.realNameZh || user.username || t('ui.未知操作人', '未知操作人'), eggs_by_grade: eggsByGrade,
    };
    if(managedHouse)for(const k of ['mortality_qty','elimination_qty','mortality_reason','culling_reason'])delete payload[k];
    writing.current=true;setPosting(true);
    try {
      const res = await fetch(`${API_BASE}/api/v3/farm/daily-logs`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(payload) });
      if (!res.ok) { const result = await res.json().catch(() => ({ message: res.statusText })); throw new Error(result?.message || result?.msg || `HTTP ${res.status}`); }
      setHistoryHouse(selectedHouse); setHistoryDate(formDate); setHistoryShift(''); setHistoryPage(0); await loadData(); setRows([mkRow(1, officialReport?row.shift:'DAILY')]);
      setSubmitted(true); setTimeout(() => setSubmitted(false), 3000);
    } catch (error: unknown) {
      toast.error(`${t('ui.日报提交失败：', '日报提交失败：')}${error instanceof Error ? error.message : t('ui.未知错误', '未知错误')}`);
    }finally{writing.current=false;setPosting(false);}
  };
  const handleApprove = () => {
    setApproved(true);
    setTimeout(() => setApproved(false), 3000);
  };
  // G16：设备一键填入 — 选时点 + 调日差额 endpoint，填入第一行（晨班）
  const handleGenerateFromDevice = async () => {
    if (!selectedHouse) {
      toast.error(t('ui.请先选择鸡舍', '请先选择鸡舍'));
      return;
    }
    const hour = genHour === '' ? null : Number(genHour);
    if (hour != null && (Number.isNaN(hour) || hour < 0 || hour > 23)) {
      toast.error(t('ui.时点须为 0-23', '时点须为 0-23'));
      return;
    }
    setShowGenModal(false);
    const turn=selection.current;
    setGenerating(true);
    setGenResult(null);
    try {
      const token = typeof window !== 'undefined' ? sessionStorage.getItem('phoenix_token') : '';
      const res = await fetch(`${API_BASE}/api/v3/iot/devices/daily-report/generate`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {})
        },
        body: JSON.stringify({
          house_code: selectedHouse,
          log_date: formDate,
          ...(hour != null ? { snapshot_hour: hour } : {})
        })
      });
      const d = await res.json();
      if(turn!==selection.current)return;
      if (d.ok) {
        setGenResult(d);
        loadData();
        if (d.feedKg != null || d.waterL != null || d.avgTemp != null) {
          setRows(prev => prev.map((r, i) => i !== 0 ? r : {
            ...r,
            feedKg: d.feedKg != null ? String(d.feedKg) : r.feedKg,
            waterL: d.waterL != null ? String(d.waterL) : r.waterL,
            temp: d.avgTemp != null ? String(Number(d.avgTemp).toFixed(1)) : r.temp,
            humidity: d.avgHum != null ? String(Number(d.avgHum).toFixed(1)) : r.humidity
          }));
        }
      } else {
        toast.error(d.error || t('ui.生成失败', '生成失败'));
      }
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setGenerating(false);
    }
  };
  const hasGradeInput = rows.some(row => Object.values(row.gradeQty).some(value => value !== ''));
  const saleableGrades = productGrades.filter(grade => grade.is_saleable);
  const total = {
    eggs: rows.reduce((sum, row) => sum + gradeSumOf(row.gradeQty), 0),
    reportedEggs: rows.reduce((sum, row) =>
      sum + saleableGrades.reduce((subtotal, grade) => subtotal + (Number(row.gradeQty[grade.grade_code]) || 0), 0), 0),
    deadCull: rows.reduce((sum, r) => sum + (Number(r.deaths) || 0) + (Number(r.elimination) || 0), 0),
    feedKg: rows.reduce((sum, r) => sum + (Number(r.feedKg) || 0), 0)
  };
  const visibleReports = historyStatus === 'ready' ? reports : [];
  return <div className="animate-fade-in">
      <PageHeader title={t('ui.日生产日报录入', '日生产日报录入')} subtitle={t('ui.一次录入当日生产数据', '一次录入当日生产数据')} breadcrumb={[t('ui.养殖管理', '养殖管理'), t('ui.日生产日报', '日生产日报')]} actions={<div style={{
      display: 'flex',
      gap: 10,
      flexWrap: 'wrap'
    }}>
            <button type="button" style={secondaryActionButton} onClick={() => historyRef.current?.scrollIntoView({
        behavior: 'smooth'
      })}>{t('ui.历史记录', '历史记录')}</button>
            <DailyReportExport grades={productGrades} />
            {canEdit && <button type="button" onClick={() => setShowGenModal(true)} disabled={generating || !selectedHouse} style={{
        opacity: generating || !selectedHouse ? 0.6 : 1,
        cursor: generating || !selectedHouse ? 'not-allowed' : 'pointer',
        padding: '8px 16px', borderRadius: 6, fontSize: 13, fontWeight: 600,
        background: 'linear-gradient(135deg, #06B6D4, #2563EB)', color: '#fff',
        border: 'none', display: 'inline-flex', alignItems: 'center', gap: 6,
      }}>
                <Cpu size={15} />{generating ? t('ui.生成中...', '生成中...') : t('ui.⚡ 设备数据一键填入', '⚡ 设备数据一键填入')}
              </button>}
            {canEdit && <button type="button" style={primaryActionButton} disabled={posting||!allowReport} onClick={handleSubmit}>
                <Save size={15} />{t('ui.提交日报', '提交日报')}
              </button>}
          </div>} />

      {/* 状态横幅 */}
      {submitted && <div style={{
      marginBottom: 12,
      padding: '12px 16px',
      backgroundColor: 'color-mix(in srgb,var(--status-success) 12%,transparent)',
      borderRadius: 'var(--radius-md)',
      color: 'var(--status-success)',
      fontWeight: 600,
      fontSize: 13,
      border: '1px solid color-mix(in srgb,var(--status-success) 40%,transparent)'
    }}>✓ {t('ui.日报已成功提交！', '日报已成功提交！')}</div>}
      {approved && <div style={{
      marginBottom: 12,
      padding: '12px 16px',
      backgroundColor: 'color-mix(in srgb,var(--status-success) 12%,transparent)',
      borderRadius: 'var(--radius-md)',
      color: 'var(--status-success)',
      fontWeight: 600,
      fontSize: 13,
      border: '1px solid color-mix(in srgb,var(--status-success) 40%,transparent)'
    }}>✓ {t('ui.日报审核已通过！', '日报审核已通过！')}</div>}
      {genResult && <div style={{
      marginBottom: 12,
      padding: '12px 16px',
      backgroundColor: 'color-mix(in srgb,var(--color-primary) 10%,transparent)',
      borderRadius: 'var(--radius-md)',
      color: 'var(--color-primary)',
      fontSize: 13,
      border: '1px solid color-mix(in srgb,var(--color-primary) 30%,transparent)',
      display: 'flex',
      alignItems: 'center',
      gap: 8
    }}>
          <Cpu size={14} />{genResult.message}{genResult.usageStatus==='INCOMPLETE_OR_COUNTER_RESET'&&<strong> · 料水读数缺失或计数器回零；未知值未填为零，请实测核对。</strong>}
          {genResult.feedKg != null && ` · ${t('ui.耗料', '耗料')}: ${genResult.feedKg}kg`}
          {genResult.waterL != null && ` · ${t('ui.用水', '用水')}: ${genResult.waterL}L`}
          {genResult.avgTemp != null && ` · ${t('ui.均温', '均温')}: ${Number(genResult.avgTemp).toFixed(1)}℃`}
          {genResult.avgHum != null && ` · ${t('ui.湿度', '湿度')}: ${Number(genResult.avgHum).toFixed(1)}%`}
        </div>}

      {managedHouse&&<p role="status">已接续事件账：死淘请使用生命周期单据；{confirmedDaily?'本日报已确认，修改须独立审核。':'首次提交即确认实际日报。'} {canRecordMortality&&<a href={lifecycleHref('MORTALITY')}>{t('productionJobs.recordLoss')}</a>}</p>}
      {selectedHouse&&!allowReport&&<p role="status">{t(context?reasonKey:'common.loading')} <button onClick={()=>setRevision(n=>n+1)}>{t('common.refresh')}</button></p>}
      {/* 表单头部 */}
      <div ref={formRef} className={`${s.card} ${u.mb16}`}>
        <div className={s.cardBody} style={{
        display: 'flex',
        gap: 20,
        flexWrap: 'wrap',
        alignItems: 'center'
      }}>
          <div>
            <label className={s.lbl}>{t('common.date', '日期')}</label>
            <input type="date" value={formDate} disabled={posting} onChange={e => {resetEntry();setFormDate(e.target.value);}} className={s.inp} style={{
            width: 160
          }} />
          </div>
          <div style={{
          minWidth: 200
        }}>
            <label className={s.lbl}>{t('ui.鸡舍', '鸡舍')} <span style={{ color: 'var(--status-danger)' }}>*</span></label>
            {/* G4-E：从 brd_houses 主数据加载，仅 ACTIVE */}
            <HouseSelector value={selectedHouse} disabled={posting} onChange={value=>{resetEntry();setSelectedHouse(value);}} placeholder={t('ui.请选择鸡舍', '请选择鸡舍')} />
          </div>
          {/* 鸡舍来源档案横幅：东鹏红/粉壳 · 孟赛普通分级 · 无档案警示（整行） */}
          {verifiedOccupancy?.reviewRequired&&<span role="status">{t('breeding.daily.flockReview','该舍日缺少唯一有效鸡群，请核对鸡群和占栏记录。')}</span>}
          {verifiedOccupancy?.flockNo&&<span>{t('productionReports.flock','有效占栏鸡群')} · {verifiedOccupancy.flockNo}</span>}
          <SourceProfileBanner context="report" profile={sourceProfile} loading={sourceProfileLoading} error={profileError} houseCode={selectedHouse} style={{ flex: '1 1 100%' }} />
          {deviceHint && <div style={{
          display: 'flex',
          alignItems: 'center',
          gap: 12,
          padding: '6px 12px',
          backgroundColor: 'color-mix(in srgb,var(--color-primary) 10%,transparent)',
          border: '1px solid color-mix(in srgb,var(--color-primary) 30%,transparent)',
          borderRadius: 'var(--radius-sm)',
          fontSize: 12,
          color: 'var(--color-primary)',
          flexWrap: 'wrap'
        }}>
              <span className={u.fw600}>📡 {t('ui.传感器参考：', '传感器参考：')}</span>
              {deviceHint.temp && <span>{t('ui.温度', '温度')} {deviceHint.temp}℃</span>}
              {deviceHint.humidity && <span>{t('ui.湿度', '湿度')} {deviceHint.humidity}%</span>}
              {deviceHint.feedKg && <span>{t('ui.耗料', '耗料')} {deviceHint.feedKg}kg</span>}
              {deviceHint.waterL && <span>{t('ui.用水', '用水')} {deviceHint.waterL}L</span>}
              <span style={{
            color: 'var(--text-secondary)',
            fontSize: 11
          }}>（{t('ui.已自动预填当日数据，可手动修改', '已自动预填当日数据，可手动修改')}）</span>
            </div>}
          <div style={{
          marginLeft: 'auto',
          display: 'flex',
          gap: 24
        }}>
            {[{
            label: t('ui.当前存栏', '当前存栏'),
            val: currentQty > 0 ? currentQty.toLocaleString() : '—',
            unit: t('ui.羽', '羽'),
            accent: 'var(--text-primary)',
          }, {
            label: t('ui.全部分级枚数', '全部分级枚数'),
            val: hasGradeInput ? total.eggs.toLocaleString() : '—',
            unit: t('ui.枚', '枚'),
            accent: 'var(--color-primary)',
          }, {
            label: t('ui.日报产蛋率预览', '日报产蛋率预览'),
            val: currentQty > 0 && hasGradeInput ? (total.reportedEggs / currentQty * 100).toFixed(1) : '—',
            unit: '%',
            accent: 'var(--status-success)',
          }, {
            label: t('ui.合计死淘', '合计死淘'),
            val: total.deadCull || '—',
            unit: t('ui.羽', '羽'),
            accent: 'var(--text-primary)',
          }, {
            label: t('ui.合计饲料', '合计饲料'),
            val: total.feedKg || '—',
            unit: 'kg',
            accent: 'var(--text-primary)',
          }].map(item => <div key={item.label} className={u.tac}>
                <div style={{ fontSize: 18, fontWeight: 700, color: item.accent }}>{item.val} <span className={u.muted12}>{item.unit}</span></div>
                <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>{item.label}</div>
              </div>)}
          </div>
        </div>
      </div>

      {/* 单日数据卡片，字段上方内嵌 label，负数自动归零 */}
      <div className={s.card} style={{ marginBottom: 24, overflow: 'hidden' }}>
        <div className={s.cardHeader}>
          <span className={s.cardTitle} style={{ color: 'var(--color-primary)' }}>{t('ui.单日数据录入', '单日数据录入')}</span>
        </div>
        <div style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 14 }}>
          {rows.map(row => {
            const gradeSum = gradeSumOf(row.gradeQty);
            // G14 v2：number 输入统一封装，min=0 + onChange 拦截负数
            const numInput = (field: keyof typeof row, w = 100) => (
              <input
                type="number" min={0} step={1}
                ref={field === 'deaths' ? deathsInput : field === 'elimination' ? eliminationInput : undefined}
                onFocus={e => e.currentTarget.select()}
                value={(row as any)[field]}
                onChange={e => {
                  const v = e.target.value;
                  if (v === '' || v === '-') { updateRow(row.id, field as string, ''); return; }
                  const n = Number(v);
                  if (Number.isNaN(n) || n < 0) { updateRow(row.id, field as string, '0'); return; }
                  updateRow(row.id, field as string, v);
                }}
                className={s.inp}
                style={{ textAlign: 'right', width: w, padding: '7px 10px' }}
                placeholder="0"
              />
            );
            const textInput = (field: keyof typeof row, placeholder: string, w = 160) => (
              <input
                value={(row as any)[field]}
                onChange={e => updateRow(row.id, field as string, e.target.value)}
                className={s.inp}
                style={{ width: w, padding: '7px 10px' }}
                placeholder={placeholder}
              />
            );
            const cellStyle: React.CSSProperties = { display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 };
            const labelStyle: React.CSSProperties = { fontSize: 11, color: 'var(--text-secondary)', whiteSpace: 'nowrap' };
            return (
              <div key={row.id} style={{
                border: '1px solid var(--border)', borderRadius: 10, padding: 14, background: 'var(--bg-page)',
                display: 'flex', flexDirection: 'column', gap: 12,
              }}>
                {officialReport&&<label>{t('productionInstallments.shift','日报班次')}<DictSelect dictType="PRODUCTION_REPORT_SHIFT" value={row.shift} onChange={v=>updateRow(row.id,'shift',v)} allowEmpty={false}/></label>}
                {officialReport&&<a href="/breeding/production-inbound">{t('productionInstallments.title','正式分次生产入库')}</a>}
                {/* G19-A 三组分块 — 产蛋区 / 死淘区 / 环境区 — 用色块区分业务语义 */}
                {/* 产蛋区（绿） */}
                <div style={{
                  border: '1px solid color-mix(in srgb, var(--status-success) 30%, transparent)',
                  borderLeftWidth: 3, borderLeftColor: 'var(--status-success)',
                  borderRadius: 8, padding: '10px 12px',
                  background: 'color-mix(in srgb, var(--status-success) 4%, transparent)',
                }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--status-success)', marginBottom: 8, letterSpacing: 0.5 }}>
                    🥚 {t('ui.产蛋区', '产蛋区')}
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, minmax(0, 1fr))', gap: 10 }}>
                    {productGrades.map(g => <div key={g.grade_code} style={cellStyle}>
                      <span style={labelStyle}>{varietyShort ? `${g.grade_name}(${t(`ui.${varietyShort}`,varietyShort)})` : g.grade_name} ({g.grade_code})</span>
                      <GradeQuantityInput aria-label={`${g.grade_name} · ${t('ui.数量(枚)', '数量(枚)')}`} value={row.gradeQty[g.grade_code] ?? ''} onValueChange={safe => setRows(rs => rs.map(r => r.id === row.id ? { ...r, gradeQty: { ...r.gradeQty, [g.grade_code]: safe } } : r))} />
                    </div>)}
                    <div style={{ ...cellStyle, fontWeight: 700, color: 'var(--status-success)' }}><span style={labelStyle}>{t('ui.产蛋合计(枚)', '产蛋合计（枚）')}</span><span>{gradeSum.toLocaleString()}</span></div>
                  </div>
                </div>

                {/* 死淘区（红）— 死亡/淘汰 + 各自原因走字典 */}
                <div style={{
                  border: '1px solid color-mix(in srgb, var(--status-danger) 30%, transparent)',
                  borderLeftWidth: 3, borderLeftColor: 'var(--status-danger)',
                  borderRadius: 8, padding: '10px 12px',
                  background: 'color-mix(in srgb, var(--status-danger) 4%, transparent)',
                }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--status-danger)', marginBottom: 8, letterSpacing: 0.5 }}>
                    ⚠️ {t('ui.死淘区', '死淘登记区')}
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 10 }}>
                    <div style={cellStyle}><span style={labelStyle}>{t('ui.死亡(羽)', '死亡(羽)')}</span>{managedHouse!==false?<span>{managedHouse===null?t('breeding.daily.occupancyVerifying','占栏核实中'):'事件账汇总'}</span>:numInput('deaths',130)}</div>
                    <div style={cellStyle}><span style={labelStyle}>{t('ui.死亡原因', '死亡原因')}</span>
                      <DictSelect dictType="BRD_MORTALITY_REASON"
                        value={String(row.mortalityReason ?? '')}
                        onChange={v => updateRow(row.id, 'mortalityReason', v)}
                        placeholder={t('ui.请选择', '请选择')} />
                    </div>
                    <div style={cellStyle}><span style={labelStyle}>{t('ui.淘汰(羽)', '淘汰(羽)')}</span>{managedHouse!==false?<span>{managedHouse===null?t('breeding.daily.occupancyVerifying','占栏核实中'):'事件账汇总'}</span>:numInput('elimination',130)}</div>
                    <div style={cellStyle}><span style={labelStyle}>{t('ui.淘汰原因', '淘汰原因')}</span>
                      <DictSelect dictType="BRD_CULLING_REASON"
                        value={String(row.elimReason ?? '')}
                        onChange={v => updateRow(row.id, 'elimReason', v)}
                        placeholder={t('ui.请选择', '请选择')} />
                    </div>
                  </div>
                </div>

                {/* 环境区（蓝）— 设备数据来源 */}
                <div style={{
                  border: '1px solid color-mix(in srgb, var(--color-primary) 30%, transparent)',
                  borderLeftWidth: 3, borderLeftColor: 'var(--color-primary)',
                  borderRadius: 8, padding: '10px 12px',
                  background: 'color-mix(in srgb, var(--color-primary) 4%, transparent)',
                }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--color-primary)', marginBottom: 8, letterSpacing: 0.5 }}>
                    🌡 {t('ui.环境区', '环境与消耗（可从设备一键填入）')}
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, minmax(0, 1fr))', gap: 10 }}>
                    <div style={cellStyle}><span style={labelStyle}>{t('ui.饲料(kg)', '饲料(kg)')}</span>{numInput('feedKg', 130)}</div>
                    <div style={cellStyle}><span style={labelStyle}>{t('ui.用水(L)', '用水(L)')}</span>{numInput('waterL', 130)}</div>
                    <div style={cellStyle}><span style={labelStyle}>{t('ui.温度(℃)', '温度(℃)')}</span>{numInput('temp', 130)}</div>
                    <div style={cellStyle}><span style={labelStyle}>{t('ui.湿度(%)', '湿度(%)')}</span>{numInput('humidity', 130)}</div>
                    <div style={cellStyle}><span style={labelStyle}>{t('common.remark', '备注')}</span>{textInput('remark', `${t('common.remark', '备注')}...`, 160)}</div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
        {/* G14：底部大型保存按钮（PageHeader 顶部按钮另保留） */}
        {canEdit && (
          <div style={{ display: 'flex', justifyContent: 'center', padding: '16px 0', borderTop: '1px solid var(--border)' }}>
            <button type="button" disabled={posting||!allowReport} onClick={handleSubmit} style={{ ...primaryActionButton, minWidth: 240, padding: '12px 32px', fontSize: 15, fontWeight: 700, justifyContent: 'center' }}>
              <Save size={18} /> {t('ui.提交日报', '提交日报')}
            </button>
          </div>
        )}
      </div>

      {/* 历史记录 */}
      <h3 ref={historyRef} style={{
      fontSize: 15,
      fontWeight: 700,
      marginBottom: 12,
      color: 'var(--color-primary)',
      display: 'flex',
      alignItems: 'center',
      gap: 8
    }}>
        {t('ui.近期日报记录', '近期日报记录')}
        {historyHouse && <span style={{
        fontSize: 12,
        fontWeight: 500,
        color: 'var(--text-secondary)',
        backgroundColor: 'var(--bg-page)',
        border: '1px solid var(--border)',
        borderRadius: 12,
        padding: '2px 10px'
      }}>{houses.find(h => h.code === historyHouse)?.label || historyHouse}</span>}
      </h3>
      <div style={{ display: 'flex', gap: 12, marginBottom: 12, flexWrap: 'wrap' }}>
        <label>
          {t('ui.鸡舍', '鸡舍')}
          <HouseSelector value={historyHouse} onChange={value => { setHistoryPage(0); setHistoryHouse(value); }} placeholder={t('common.all', '全部')} />
        </label>
        <label>
          {t('common.date', '日期')}
          <input type="date" value={historyDate} onChange={event => { setHistoryPage(0); setHistoryDate(event.target.value); }} />
        </label>
      </div>
      <div className={s.toolbar}>
        <label>{t('ui.班次', '班次')}
          <DictSelect dictType="PRODUCTION_REPORT_SHIFT" value={historyShift}
            onChange={value => { setHistoryPage(0); setHistoryShift(value); }} />
        </label>
        <button type="button" disabled={!historyPage || historyStatus === 'loading'}
          style={secondaryActionButton} onClick={()=>setHistoryPage(page=>page-1)}>{t('ui.上一页', '上一页')}</button>
        <button type="button" disabled={!hasNextHistory || historyStatus === 'loading'}
          style={secondaryActionButton} onClick={()=>setHistoryPage(page=>page+1)}>{t('ui.下一页', '下一页')}</button>
      </div>
      {historyStatus === 'failed' && <p role="alert">
        {t('ui.读取日报历史失败', '读取日报历史失败')}
        <button type="button" onClick={()=>void loadData()}>{t('common.retry', '重试')}</button>
      </p>}
      <div className={s.card} style={{
      overflowX: 'auto'
    }}>
        <table className={s.table}>
          <thead>
            <tr>
              {[t('common.date', '日期'), t('ui.鸡舍', '鸡舍'), t('ui.班次', '班次'), t('ui.产蛋数', '产蛋数'), t('breeding.daily.gradeDetails', '分级明细'), t('ui.脏蛋', '脏蛋'), t('ui.破损蛋', '破损蛋'), t('ui.死亡', '死亡'), t('ui.淘汰', '淘汰'), t('ui.淘汰原因', '淘汰原因'), t('ui.饲料(kg)', '饲料(kg)'), t('ui.温度', '温度'), t('ui.湿度', '湿度'), t('common.remark', '备注')].map(h => <th key={h}>{h}</th>)}
            </tr>
          </thead>
          <tbody>
            {visibleReports.map((r, i) => <tr key={i}>
                <td>{String(r.date ?? '—')}{r.id&&canCorrect&&<p><a href={lifecycleHref('REPORT_CORRECTION',r.id,String(r.house),String(r.date).slice(0,10))}>#{r.id} · {t('productionJobs.correctReport')}</a></p>}</td>
                <td>{String(r.houseName ?? r.house ?? '—')}</td>
                <td>{String(r.shift ?? '—')}</td>
                <td className={u.fw600}>{Number(r.eggs ?? 0).toLocaleString()}</td>
                <td><DailyGradeDetails value={r.eggsByGrade} grades={productGrades} /></td>
                <td style={{
              color: Number(r.dirtyEggs) > 30 ? 'var(--status-warning)' : 'var(--text-primary)'
            }}>{String(r.dirtyEggs ?? 0)}</td>
                <td style={{
              color: Number(r.brokenEggs) > 20 ? 'var(--status-danger)' : 'var(--text-primary)',
              fontWeight: Number(r.brokenEggs) > 20 ? 700 : 'normal'
            }}>{String(r.brokenEggs ?? 0)}</td>
                <td style={{
              color: Number(r.deaths) > 8 ? 'var(--status-danger)' : 'var(--text-primary)'
            }}>{String(r.deaths ?? '—')}</td>
                <td style={{
              color: Number(r.elimination) > 0 ? 'var(--status-warning)' : 'var(--text-primary)'
            }}>{Number(r.elimination) > 0 ? String(r.elimination) : '—'}</td>
                <td className={u.muted12}>{cullingReasonLabel(r.cullingReason, cullingReasonCodeMap)}</td>
                <td>{String(r.feedKg ?? '—')}</td>
                <td>{r.temp == null || r.temp === '' ? '—' : `${r.temp}℃`}</td>
                <td>{r.humidity == null || r.humidity === '' ? '—' : `${r.humidity}%`}</td>
                <td className={u.muted12}>{String(r.remark ?? '—')}</td>
              </tr>)}
            {historyStatus === 'ready' && !visibleReports.length && <tr><td colSpan={14} style={{
              padding: 24,
              textAlign: 'center',
              color: 'var(--text-secondary)',
              fontSize: 13
            }}>{t('ui.暂无该鸡舍的日报记录', '暂无该鸡舍的日报记录')}</td></tr>}
          </tbody>
        </table>
      </div>

      {/* G16：设备数据一键填入 — 选时点 modal */}
      <ModalV2 open={showGenModal} onClose={() => setShowGenModal(false)} title={t('ui.设备数据一键填入', '设备数据一键填入')} width={520}>
        <div style={{ padding: 12, background: 'var(--bg-muted)', borderRadius: 8, fontSize: 12, color: 'var(--text-secondary)', marginBottom: 16, lineHeight: 1.6 }}>
          <div>· {t('ui.饲料/用水', '饲料/用水')} = {t('ui.今日累计读数 − 昨日累计读数（当日用量）', '今日累计读数 − 昨日累计读数（当日用量）')}</div>
          <div>· {t('ui.温度/湿度', '温度/湿度')} = {t('ui.当日均值', '当日均值')}</div>
          <div>· {t('ui.填入当日数据行', '填入当日数据行')}</div>
        </div>
        <div style={{ marginBottom: 14 }}>
          <label style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)', display: 'block', marginBottom: 6 }}>
            {t('ui.采集时点（0-23 小时，留空 = 全天 24h 累计）', '采集时点（0-23 小时，留空 = 全天 24h 累计）')}
          </label>
          <input type="number" min={0} max={23} step={1} value={genHour} onChange={e => {
            const v = e.target.value;
            if (v === '') { setGenHour(''); return; }
            const n = Number(v);
            if (!Number.isNaN(n) && n >= 0 && n <= 23) setGenHour(n);
          }} placeholder="17" className={s.inp} style={{ width: '100%', padding: '8px 12px', fontSize: 14 }} />
          <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 4 }}>
            {t('ui.建议每天 17:00 集蛋后采集一次', '建议每天 17:00 集蛋后采集一次')}
          </div>
        </div>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button type="button" style={secondaryActionButton} onClick={() => setShowGenModal(false)}>
            {t('common.cancel', '取消')}
          </button>
          <button type="button" style={primaryActionButton} onClick={handleGenerateFromDevice}>
            <Cpu size={14} />{t('common.confirm', '确认')}
          </button>
        </div>
      </ModalV2>
    </div>;
}
