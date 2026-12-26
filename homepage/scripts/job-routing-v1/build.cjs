// Only additive objects. No changes to the 38-column collection or application write contract.
const fs=require('node:fs'), path=require('node:path');
const applied="(status IS NULL OR TRIM(status) = '' OR LOWER(TRIM(status)) IN ('submitted', 'applied'))";
const source=`CASE lower(trim(source))
 WHEN 'jobright.ai' THEN 'jobright' WHEN 'jobright' THEN 'jobright' WHEN 'greenhouse via jobright + gmail otp' THEN 'jobright'
 WHEN 'career connect' THEN 'rit_career_connect' WHEN 'rit career connect' THEN 'rit_career_connect' WHEN 'careerconnect' THEN 'rit_career_connect'
 WHEN 'handshake' THEN 'handshake' WHEN 'handshake (recruiter)' THEN 'handshake' WHEN 'linkedin' THEN 'linkedin'
 WHEN 'indeed' THEN 'indeed' WHEN 'company website' THEN 'employer_site' WHEN 'ziprecruiter' THEN 'ziprecruiter'
 WHEN 'teal' THEN 'teal' WHEN 'hacker news' THEN 'hacker_news' WHEN 'ycombinator' THEN 'y_combinator'
 WHEN 'simplifyjobs new-grad-positions list' THEN 'simplify' WHEN 'simplify' THEN 'simplify'
 WHEN 'prosple' THEN 'prosple' WHEN 'academic advisor' THEN 'academic_advisor' WHEN 'national labor exchange' THEN 'national_labor_exchange'
 WHEN 'welcome to the jungle' THEN 'welcome_to_the_jungle' WHEN 'welcometothejungle' THEN 'welcome_to_the_jungle'
 ELSE NULL END`;
// Do not extract a provider by searching arbitrary query strings, domains or path fragments.
const rest=`substr(trim(application_url),instr(trim(application_url),'://')+3)`;
const authority=`lower(substr(${rest},1,instr(${rest}||'/','/')-1))`;
const host=`CASE WHEN (lower(trim(application_url)) GLOB 'https://*' OR lower(trim(application_url)) GLOB 'http://*') AND ${authority} NOT GLOB '*[^a-z0-9.-]*' THEN nullif(${authority},'') END`;
const direct={'job-boards.greenhouse.io':'greenhouse','boards.greenhouse.io':'greenhouse','job-boards.eu.greenhouse.io':'greenhouse','boards.eu.greenhouse.io':'greenhouse','jobs.lever.co':'lever','jobs.eu.lever.co':'lever','jobs.ashbyhq.com':'ashby','jobs.smartrecruiters.com':'smartrecruiters','careers.smartrecruiters.com':'smartrecruiters','careers.kula.ai':'kula','ats.rippling.com':'rippling','jobs.gem.com':'gem','jobs.dover.com':'dover','app.dover.com':'dover','www.comeet.com':'comeet','www.hirebridge.com':'hirebridge','recruit.hirebridge.com':'hirebridge','recruiting.ultipro.com':'ukg','recruiting2.ultipro.com':'ukg','myjobs.adp.com':'adp','workforcenow.adp.com':'adp','apply.workable.com':'workable','jobs.jobvite.com':'jobvite'};
const suffix={'myworkdayjobs.com':'workday','myworkdaysite.com':'workday','icims.com':'icims','taleo.net':'taleo','eightfold.ai':'eightfold','breezy.hr':'breezy','applytojob.com':'jazzhr','zohorecruit.com':'zoho_recruit','oraclecloud.com':'oracle','successfactors.com':'successfactors','successfactors.eu':'successfactors'};
const urlProvider=`CASE host ${Object.entries(direct).map(([h,p])=>`WHEN '${h}' THEN '${p}'`).join('\n ')} ELSE CASE ${Object.entries(suffix).map(([h,p])=>`WHEN host GLOB '*.${h}' THEN '${p}'`).join('\n ')} END END`;
const declared=`CASE lower(trim(source)) ${[...new Set([...Object.values(direct),...Object.values(suffix)])].map(p=>`WHEN '${p}' THEN '${p}'`).join('\n ')}
 WHEN 'direct greenhouse' THEN 'greenhouse' WHEN 'greenhouse job board' THEN 'greenhouse' WHEN 'greenhouse via jobright + gmail otp' THEN 'greenhouse'
 WHEN 'ashby manual' THEN 'ashby' WHEN 'ashby manual no jobright ext' THEN 'ashby' WHEN 'employer careers / ashby' THEN 'ashby'
 WHEN 'lever direct' THEN 'lever' WHEN 'ultipro' THEN 'ukg' WHEN 'sap successfactors' THEN 'successfactors' WHEN 'oracle hcm + gmail otp' THEN 'oracle'
 ELSE NULL END`;
const existing=`CASE lower(trim(ats_provider)) WHEN 'unknown' THEN NULL WHEN 'ultipro' THEN 'ukg' WHEN 'myworkdayjobs' THEN 'workday' WHEN 'smart_recruiters' THEN 'smartrecruiters' ELSE nullif(lower(trim(ats_provider)),'') END`;
const statements=[],down=[];
function add(type,name,sql){statements.push(`CREATE ${type} IF NOT EXISTS ${name} ${sql};`);down.unshift(`DROP ${type} IF EXISTS ${name};`)}
const idx=(name,sql)=>add('INDEX','idx_jr1_'+name,'ON '+sql),view=(name,sql)=>add('VIEW','job_'+name+'_v1','AS\n'+sql);
idx('app_external','job_applications(external_id) WHERE external_id IS NOT NULL');
idx('app_url','job_applications(application_url) WHERE application_url IS NOT NULL');
idx('app_collection','job_applications(collection_id) WHERE collection_id IS NOT NULL');
idx('applied_date',`job_applications(date DESC,id DESC,submitted_at) WHERE ${applied}`);
idx('source_url','job_collection(source,source_url)');
idx('aliases',`job_collection(id) WHERE sources_json <> '[]'`);
idx('links',`job_collection(id) WHERE application_ids_json <> '[]'`);
idx('active_queue',`job_collection(status,availability,first_seen_at DESC,id DESC) WHERE archived_at IS NULL`);
idx('priority',`job_collection(json_extract(metadata_json,'$.priority.lane'),json_extract(metadata_json,'$.priority.rank'),id) WHERE archived_at IS NULL AND status='pending' AND availability<>'expired'`);
idx('app_source',`job_applications(${source},date DESC,id DESC)`);
const fullProvider=urlProvider.replace(/\bhost\b/g,host);
idx('app_ats',`job_applications(coalesce(NULL,${fullProvider},${declared}),date DESC,id DESC)`);
idx('collection_ats',`job_collection(coalesce(${existing},${fullProvider},${declared}),first_seen_at DESC,id DESC)`);
view('source_aliases',`SELECT j.id AS collection_id,json_extract(s.value,'$.identity_key') AS identity_key,json_extract(s.value,'$.source') AS source,json_extract(s.value,'$.source_job_id') AS source_job_id,json_extract(s.value,'$.source_url') AS source_url
FROM job_collection j,json_each(j.sources_json) s WHERE j.sources_json <> '[]' AND s.type='object'`);
view('application_links',`SELECT id AS application_id,collection_id FROM job_applications WHERE collection_id IS NOT NULL
UNION ALL
SELECT s.value AS application_id,min(j.id) AS collection_id FROM job_collection j,json_each(j.application_ids_json) s
JOIN job_applications a ON a.id=s.value AND a.collection_id IS NULL
WHERE j.application_ids_json <> '[]' AND s.type='integer' GROUP BY s.value HAVING count(DISTINCT j.id)=1`);
for(const coll of [true,false]){
const table=coll?'job_collection':'job_applications';
const fields=coll?`id,company,role,status,availability,archived_at,first_seen_at,source_job_id,json_extract(metadata_json,'$.discovery_source') AS discovery_detail,ats_tenant,ats_job_id,json_extract(metadata_json,'$.priority.lane') AS priority_lane,json_extract(metadata_json,'$.priority.rank') AS priority_rank`:`id,company,role,date,status,collection_id,external_id,duration_seconds,interviewed,${applied} AS is_applied`;
view(coll?'collection_routes':'application_routes',`WITH input AS (SELECT ${fields},source AS raw_source,${source} AS discovery_source,${host} AS host,${declared} AS reported_ats,${coll?existing:'NULL'} AS explicit_ats,coalesce(${coll?existing:'NULL'},${fullProvider},${declared}) AS ats_provider FROM ${table}),
classified AS (SELECT *,${urlProvider} AS url_ats FROM input)
SELECT *,
 CASE WHEN explicit_ats IS NOT NULL THEN 'record' WHEN url_ats IS NOT NULL THEN 'hostname' WHEN reported_ats IS NOT NULL THEN 'source_label' ELSE 'unknown' END AS ats_evidence,
 CASE WHEN url_ats IS NOT NULL AND coalesce(explicit_ats,reported_ats)<>url_ats THEN 1 ELSE 0 END AS ats_conflict FROM classified`);
}
view('submission_routes',`SELECT a.id,a.company,a.role,a.date,a.status,a.raw_source,a.host,c.discovery_detail,coalesce(c.discovery_source,a.discovery_source) AS discovery_source,
 coalesce(c.explicit_ats,a.url_ats,c.url_ats,a.reported_ats,c.reported_ats) AS ats_provider,
 CASE WHEN c.explicit_ats IS NOT NULL THEN 'collection_record' WHEN a.url_ats IS NOT NULL THEN 'hostname' WHEN c.url_ats IS NOT NULL THEN 'collection_hostname' WHEN coalesce(a.reported_ats,c.reported_ats) IS NOT NULL THEN 'source_label' ELSE 'unknown' END AS ats_evidence,
 CASE WHEN a.ats_conflict OR c.ats_conflict OR (c.ats_provider IS NOT NULL AND a.ats_provider IS NOT NULL AND c.ats_provider<>a.ats_provider) THEN 1 ELSE 0 END AS ats_conflict,
 l.collection_id,c.ats_tenant,c.ats_job_id,a.external_id,a.duration_seconds,a.interviewed
FROM job_application_routes_v1 a LEFT JOIN job_application_links_v1 l ON l.application_id=a.id LEFT JOIN job_collection_routes_v1 c ON c.id=l.collection_id WHERE a.is_applied=1`);
view('review_queue',`SELECT id,company,role,discovery_source,ats_provider,ats_tenant,ats_job_id,availability,priority_lane,priority_rank,first_seen_at FROM job_collection_routes_v1 WHERE archived_at IS NULL AND status='pending' AND availability<>'expired'`);
for(const [file,sql] of [['up.sql',statements],['down.sql',down]])fs.writeFileSync(path.join(__dirname,file),sql.join('\n\n')+'\n');
