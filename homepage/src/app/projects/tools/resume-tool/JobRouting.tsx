'use client'

export type Routing = {
  ats_provider: string | null
  discovery_source: string | null
  ats_tenant: string | null
  ats_job_id: string | null
  ats_evidence: string
  ats_conflict: boolean
}

const providers: Record<string,string> = {
  adp:'ADP', ashby:'Ashby', breezy:'Breezy', comeet:'Comeet', dover:'Dover', eightfold:'Eightfold', gem:'Gem',
  greenhouse:'Greenhouse', handshake:'Handshake', hirebridge:'Hirebridge', icims:'iCIMS', jazzhr:'JazzHR',
  jobvite:'Jobvite', kula:'Kula', lever:'Lever', oracle:'Oracle', phenom:'Phenom', rippling:'Rippling',
  smartrecruiters:'SmartRecruiters', successfactors:'SAP SuccessFactors', taleo:'Taleo', ukg:'UKG',
  workable:'Workable', workday:'Workday', zoho_recruit:'Zoho Recruit',
}
const sources: Record<string,string> = {
  academic_advisor:'Academic advisor', employer_site:'Employer site', hacker_news:'Hacker News', handshake:'Handshake',
  indeed:'Indeed', jobright:'Jobright', linkedin:'LinkedIn', national_labor_exchange:'National Labor Exchange',
  prosple:'Prosple', rit_career_connect:'RIT Career Connect', simplify:'Simplify', teal:'Teal',
  welcome_to_the_jungle:'Welcome to the Jungle', y_combinator:'Y Combinator', ziprecruiter:'ZipRecruiter',
}
export function routeLabel(value?: string | null) {
  if (!value) return 'Unknown'
  return Object.hasOwn(providers,value) ? providers[value] : Object.hasOwn(sources,value) ? sources[value] : value
}
export const emptyRoute = {ats_provider:'',discovery_source:''}
export function RouteFilters({value,onChange}:{value:typeof emptyRoute;onChange:(next:typeof emptyRoute)=>void}) {
  return <div className="flex flex-wrap items-end gap-3">
    {(['ats_provider','discovery_source'] as const).map(key=>{
      const ats = key === 'ats_provider'
      return <label key={key} className="min-w-36 flex-1 text-xs font-medium text-foreground/70">
        {ats ? 'Application platform (ATS)' : 'Discovery source'}
        <select value={value[key]} onChange={e=>onChange({...value,[key]:e.target.value})}
          className="mt-1 block min-h-10 w-full rounded-lg border border-glass-border bg-background px-3 py-2 text-sm text-foreground focus-visible:outline-2">
          <option value="">{ats?'All platforms':'All sources'}</option>
          {Object.entries(ats?providers:sources).map(([id,label])=><option key={id} value={id}>{label}</option>)}
          <option value="unknown">Unknown</option>
        </select>
      </label>
    })}
    {(value.ats_provider || value.discovery_source) && <button type="button" className="min-h-10 px-2 text-xs underline underline-offset-4" onClick={()=>onChange(emptyRoute)}>Clear routing filters</button>}
  </div>
}
export function RouteLine({route}:{route?:Routing|null}) {
  if (!route) return null
  return <span className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-foreground/65">
    <span>ATS: <span className="font-medium text-foreground/85">{routeLabel(route.ats_provider)}</span></span>
    <span>Found via: {routeLabel(route.discovery_source)}</span>
    {route.ats_conflict && <span className="font-medium text-amber-700 dark:text-amber-300">Check ATS match</span>}
  </span>
}
