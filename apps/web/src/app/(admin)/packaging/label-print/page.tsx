import Link from 'next/link';
import styles from '@/components/packaging/packing-history-list.module.css';
export default function LegacyPrintLink(){return <section className={styles.page}><header className={styles.header}><div><h1>标签打印</h1><p>请从已保存的原包装单继续标签核验或补打。旧分级参数不会生成箱码。</p></div></header><section className={styles.results}><div className={styles.resultsHeader}><div><h2>选择原包装单</h2><p>原单及标签权限按当前账号校验。</p></div></div><div className={styles.empty}><Link className={styles.recordLink} href="/packaging/history">查询包装历史</Link></div></section></section>;}
