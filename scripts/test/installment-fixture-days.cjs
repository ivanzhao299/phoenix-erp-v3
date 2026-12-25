// The disposable HTTP fixture owns the dates, including across a midnight browser run.
module.exports=async function fixtureDays(api) {
  if (new URL(api).hostname!=='127.0.0.1') throw Error('Owned loopback fixture required');
  const response=await fetch(api+'/api/system/fixture-days',{redirect:'error',signal:AbortSignal.timeout(10000)});
  if (!response.ok) throw Error('Missing synthetic fixture calendar');
  const dates=await response.json();
  if (dates.synthetic!==true || ![dates.day,dates.firstDay].every(day=>/^\d{4}-\d{2}-\d{2}$/.test(day)) ||
      Date.parse(dates.firstDay)-Date.parse(dates.day)!==86400000) throw Error('Invalid synthetic fixture calendar');
  return dates;
};
