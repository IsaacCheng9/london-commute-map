/**
 * Fare zones by station name.
 *
 * Source: Stations.csv in TfL's station data feed dated 20 October 2026
 * (https://api.tfl.gov.uk/stationdata/tfl-stationdata-detailed.zip), plus the
 * "zone" field of https://api.tfl.gov.uk/StopPoint/Search for Surbiton and
 * Twickenham. Bank / Monument and Custom House are aliases used by the demo
 * and the timetable. The outside list adds demo stations that TfL gives no
 * zone. TfL's transport data licence, based on the Open Government Licence
 * v2.0, allows reuse with the attribution shown in the main README:
 * https://tfl.gov.uk/corporate/terms-and-conditions/transport-data-service
 *
 * Trams have no numbered zones. Include Wimbledon Tram as an alias for
 * the shared rail station.
 */
const STATIONS_BY_ZONE: Readonly<Record<string, string>> = {
  "1": `
    Aldgate; Aldgate East; Angel; Baker Street; Bank; Bank / Monument; Barbican;
    Battersea Power Station; Bayswater; Blackfriars; Bond Street; Borough;
    Cannon Street; Chancery Lane; Charing Cross; City Thameslink; Covent Garden;
    Edgware Road; Embankment; Euston; Euston Square; Farringdon;
    Gloucester Road; Goodge Street; Great Portland Street; Green Park;
    High Street Kensington; Holborn; Hyde Park Corner; King's Cross St Pancras;
    Knightsbridge; Lambeth North; Lancaster Gate; Leicester Square;
    Liverpool Street; London Bridge; Mansion House; Marble Arch; Marylebone;
    Monument; Moorgate; Nine Elms; Old Street; Oxford Circus; Paddington;
    Piccadilly Circus; Pimlico; Queensway; Regent's Park; Russell Square;
    Shoreditch High Street; Sloane Square; South Kensington; Southwark;
    St James's Park; St Paul's; Temple; Tottenham Court Road; Tower Gateway;
    Tower Hill; Victoria; Warren Street; Waterloo; Westminster`,
  "1/2": `
    Earl's Court; Elephant & Castle; Hoxton; Kennington; Notting Hill Gate;
    Vauxhall`,
  "2": `
    All Saints; Arsenal; Barons Court; Belsize Park; Bermondsey; Bethnal Green;
    Blackwall; Bow Church; Bow Road; Brixton; Brockley; Brondesbury;
    Brondesbury Park; Caledonian Road; Caledonian Road & Barnsbury;
    Cambridge Heath; Camden Road; Camden Town; Canada Water; Canary Wharf;
    Canonbury; Chalk Farm; Clapham Common; Clapham High Street;
    Clapham Junction; Clapham North; Crossharbour; Dalston Junction;
    Dalston Kingsland; Denmark Hill; Deptford; Devons Road; East Acton;
    Finchley Road; Finchley Road & Frognal; Finsbury Park; Fulham Broadway;
    Goldhawk Road; Gospel Oak; Hackney Central; Hackney Downs; Hackney Wick;
    Haggerston; Hammersmith; Hampstead Heath; Heron Quays; Highbury & Islington;
    Holland Park; Holloway Road; Homerton; Imperial Wharf; Island Gardens;
    Kensal Green; Kensal Rise; Kensington; Kentish Town; Kentish Town West;
    Kilburn; Kilburn High Road; Kilburn Park; Ladbroke Grove; Langdon Park;
    Latimer Road; Limehouse; London Fields; Loughborough Junction; Maida Vale;
    Mile End; Mornington Crescent; Mudchute; New Cross; New Cross Gate; Nunhead;
    Oval; Parsons Green; Peckham Rye; Poplar; Putney Bridge; Queen's Park;
    Queens Road Peckham; Ravenscourt Park; Rectory Road; Rotherhithe; Royal Oak;
    Shadwell; Shepherd's Bush; Shepherd's Bush Market; South Hampstead;
    South Quay; St John's Wood; Stamford Brook; Stepney Green; Stockwell;
    Stoke Newington; Surrey Quays; Swiss Cottage; Tufnell Park; Upper Holloway;
    Wandsworth Road; Wapping; Warwick Avenue; West Brompton; West Hampstead;
    West Hampstead Thameslink; West India Quay; West Kensington;
    Westbourne Park; Westferry; White City; Whitechapel; Wood Lane`,
  "2/3": `
    Abbey Road; Archway; Bromley-by-Bow; Canning Town; Clapham South; Clapton;
    Cutty Sark for Maritime Greenwich; Deptford Bridge; East India; East Putney;
    Elverson Road; Greenwich; Hampstead; Herne Hill; Lewisham; Manor House;
    North Acton; North Greenwich; Pudding Mill Lane; Star Lane; Stratford;
    Stratford High Street; Stratford International; Turnham Green; West Ham;
    Willesden Green; Willesden Junction`,
  "3": `
    Acton Central; Acton Main Line; Acton Town; Balham; Beckton; Beckton Park;
    Bellingham; Blackhorse Road; Brent Cross; Brent Cross West Station;
    Bruce Grove; Catford; Charlton; Chiswick Park; Colliers Wood; Cricklewood;
    Crofton Park; Crouch Hill; Custom House; Custom House for ExCel; Cyprus;
    Dollis Hill; Ealing Broadway; Ealing Common; East Finchley; Forest Gate;
    Forest Hill; Gallions Reach; Golders Green; Gunnersbury; Hanger Lane;
    Harlesden; Harringay Green Lanes; Haydons Road; Highgate; Honor Oak Park;
    King George V; Leyton; Leyton Midland Road; Leytonstone High Road;
    London City Airport; Maryland; Maze Hill; Mitcham Eastfields; Neasden;
    North Ealing; Northfields; Park Royal; Plaistow; Pontoon Dock;
    Prince Regent; Royal Albert; Royal Victoria; Seven Sisters; South Acton;
    South Ealing; South Tottenham; Southfields; St James Street; Stamford Hill;
    Stonebridge Park; Streatham; Sydenham; Tooting; Tooting Bec;
    Tooting Broadway; Tottenham Hale; Tulse Hill; Turnpike Lane; Upton Park;
    Walthamstow Central; Walthamstow Queen's Road; Wanstead Park; West Acton;
    West Ealing; West Silvertown; Westcombe Park; White Hart Lane; Wimbledon;
    Wimbledon Chase; Wimbledon Park; Wimbledon Tram; Wood Green`,
  "3/4": `
    Bounds Green; Crystal Palace; East Ham; Hendon; Hendon Central; Kew Gardens;
    Leytonstone; Manor Park; South Wimbledon; Woodgrange Park`,
  "4": `
    Abbey Wood; Alperton; Anerley; Arnos Grove; Barking; Barking Riverside;
    Barkingside; Beckenham Hill; Beckenham Junction; Birkbeck; Boston Manor;
    Burnt Oak; Chigwell; Colindale; Edmonton Green; Elmers End; Fairlop;
    Finchley Central; Gants Hill; Goodmayes; Grange Hill; Greenford; Hackbridge;
    Hainault; Hanwell; Highams Park; Hounslow Central; Hounslow East; Ilford;
    Kenton; Kingsbury; Mill Hill Broadway; Mill Hill East; Mitcham Junction;
    Morden; Morden South; New Southgate; Newbury Park; North Wembley;
    Northwick Park; Norwood Junction; Oakleigh Park; Osterley; Penge West;
    Perivale; Plumstead; Preston Road; Queensbury; Ravensbourne; Redbridge;
    Richmond; Roding Valley; Seven Kings; Shortlands; Silver Street;
    Snaresbrook; South Kenton; South Merton; South Woodford; Southall;
    Southgate; St Helier; Sudbury Hill; Sudbury Town; Sutton Common;
    Totteridge & Whetstone; Upney; Wanstead; Wembley Central; Wembley Park;
    West Finchley; Wood Street; Woodford; Woodside Park; Woolwich;
    Woolwich Arsenal`,
  "5": `
    Becontree; Bickley; Bromley South; Buckhurst Hill; Bush Hill Park;
    Canons Park; Carshalton; Chadwell Heath; Chingford; Cockfosters;
    Dagenham East; Dagenham Heathway; East Croydon; Eastcote; Edgware;
    Enfield Town; Harrow & Wealdstone; Harrow-on-the-Hill; Hayes & Harlington;
    Headstone Lane; High Barnet; Hounslow West; New Barnet; North Harrow;
    Northolt; Oakwood; Petts Wood; Pinner; Rayners Lane; Ruislip Gardens;
    South Croydon; South Harrow; South Ruislip; Southbury; Stanmore; Sutton;
    Twickenham; West Croydon; West Harrow; West Sutton`,
  "5/6": `
    Hatton Cross`,
  "6": `
    Coulsdon South; Debden; Elm Park; Elstree & Borehamwood; Emerson Park;
    Epping; Gidea Park; Harold Wood; Hatch End; Heathrow Terminal 4;
    Heathrow Terminal 5; Heathrow Terminals 2 & 3; Hillingdon; Hornchurch;
    Ickenham; Loughton; Northwood; Northwood Hills; Orpington; Purley; Romford;
    Ruislip; Ruislip Manor; Slade Green; St Mary Cray; Surbiton; Theydon Bois;
    Turkey Street; Upminster; Upminster Bridge; Uxbridge; West Drayton;
    West Ruislip`,
  "6/7": `
    Moor Park`,
  "7": `
    Carpenders Park; Chorleywood; Croxley; Rickmansworth; Theobalds Grove;
    Watford`,
  "8": `
    Bushey; Chalfont & Latimer; Cheshunt; Dartford; Swanley; Watford High Street`,
  "9": `
    Amersham; Brentwood; Chesham`,
  outside: `
    Burnham; Guildford; Hatfield; Iver; Langley; Maidenhead; Potters Bar;
    Reading; Sevenoaks; Shenfield; Slough; St Albans City; Taplow; Twyford;
    Watford Junction; Welwyn Garden City`,
};

/** Mark stations known to be outside the numbered fare zones. */
export const OUTSIDE_ZONES = "outside";

/**
 * Reduce a station name to a key shared by the demo network, the timetable and
 * TfL's list, for example "Bank DLR (DLR)" and "Bank" both become "bank".
 */
function stationKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/(\s*\([^()]*\))+$/, "")
    .replace(/ dlr$/, "")
    .replaceAll("&", "and")
    .replace(/[^a-z0-9]/g, "");
}

const ZONE_BY_STATION: ReadonlyMap<string, string> = new Map(
  Object.entries(STATIONS_BY_ZONE).flatMap(([zone, names]) =>
    names.split(";").map((name) => [stationKey(name.trim()), zone] as const),
  ),
);

/**
 * Return a station's fare zone, such as "2" or "2/3" on a boundary,
 * OUTSIDE_ZONES beyond Zone 9, or undefined when the zone is not known.
 */
export function getFareZone(stationName: string): string | undefined {
  // Bus stops can share a station's name but do not belong to a zone.
  if (stationName.endsWith(" (Bus)")) return undefined;
  return ZONE_BY_STATION.get(stationKey(stationName));
}
