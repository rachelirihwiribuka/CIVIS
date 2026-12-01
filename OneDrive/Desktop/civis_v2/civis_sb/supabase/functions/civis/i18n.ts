// USSD screens are limited to about 182 characters, so every text is short.
// Kinyarwanda and French should be reviewed by a native speaker before launch.
export const LANGS: Record<string, string> = { "1": "en", "2": "rw", "3": "fr" };
export type Lang = "en" | "rw" | "fr";
type Texts = Record<string, any>;
export const T: Record<string, Texts> = {
  en: {
    main: "CIVIS emergency reports\n1. Report an incident\n2. Check report status\n3. Verify a report",
    cat: "What happened?", province: "Select province:", district: "Select district:", sector: "Select sector (or type its name):", more: "0. More", nomatch: "Not found.",
    ask_sector: "Type your sector name:", ask_cell: "Type your cell name (0 = skip):", ask_land: "Type village or nearby landmark (0 = skip):",
    sev: "How serious?\n1. Dangerous now\n2. Serious\n3. Minor", inj: "Is anyone hurt?\n1. Yes\n2. No\n3. Not sure",
    confirm: "Send report?\n{summary}\n1. Send\n2. Cancel",
    sent: "Thank you. Report {ref} sent to {inst}. You will get SMS updates.", dup: "Thank you. Report {ref} received. Others reported this too; {inst} is handling it.",
    limit: "Daily report limit reached. Please try again tomorrow.",
    gate: "Report {ref} ({cat}) received. Status: {status}. Handled by {inst}.\nReport another incident?\n1. Yes, continue\n2. No, exit", bye: "Thank you. We will keep you updated by SMS.",
    v_pick: "Select an incident to confirm:", v_none: "No open reports to verify in this area.", v_ask: "{what}\nDid this really happen near you?\n1. Yes, I confirm\n2. No, I don't see it",
    v_ok: "Thank you. Your answer was recorded. It helps responders but does not confirm or close the report by itself.", v_own: "You cannot verify your own report.", v_dup: "You already answered for this report.",
    v_closed: "This report is already closed.", v_limit: "Daily limit reached. Please try again tomorrow.",
    cancel: "Report cancelled.", invalid: "Invalid choice. Please dial again.", ask_ref: "Enter your reference number (e.g. 231):", nf: "Report not found for this phone number.",
    status: "Report {ref}\n{cat}\nStatus: {status}\nHandled by: {inst}", sevs: ["Dangerous", "Serious", "Minor"],
    statuses: { RECEIVED: "Received", ASSIGNED: "Assigned", IN_PROGRESS: "In progress", RESOLVED: "Resolved" },
  },
  rw: {
    main: "CIVIS ibibazo bitunguranye\n1. Tanga ikibazo\n2. Reba aho ikibazo kigeze\n3. Emeza ikibazo cyatanzwe",
    cat: "Byagenze bite?", province: "Hitamo Intara:", district: "Hitamo Akarere:", sector: "Hitamo Umurenge (cyangwa wandike izina):", more: "0. Ibindi", nomatch: "Ntibonetse.",
    ask_sector: "Andika izina ry'Umurenge:", ask_cell: "Andika izina ry'Akagari (0 = simbuka):", ask_land: "Andika umudugudu cyangwa ahantu hazwi (0 = simbuka):",
    sev: "Gikomeye gute?\n1. Giteje akaga ubu\n2. Gikomeye\n3. Gito", inj: "Hari uwakomeretse?\n1. Yego\n2. Oya\n3. Simbizi",
    confirm: "Ohereza ikibazo?\n{summary}\n1. Ohereza\n2. Hagarika",
    sent: "Murakoze. Ikibazo {ref} cyoherejwe kuri {inst}. Muzabona ubutumwa bugufi.", dup: "Murakoze. Ikibazo {ref} cyakiriwe. Abandi nabo bakivuze; {inst} kirakurikiranwa.",
    limit: "Mwarengeje umubare w'ibibazo ku munsi. Mwongere ejo.",
    gate: "Ikibazo {ref} ({cat}) cyakiriwe. Aho kigeze: {status}. Gikurikiranwa na {inst}.\nMwatanga ikindi?\n1. Yego, komeza\n2. Oya, sohoka", bye: "Murakoze. Muzabona ubutumwa bugufi.",
    v_pick: "Hitamo ikibazo wemeza:", v_none: "Nta bibazo bifunguye byo kwemeza muri aka gace.", v_ask: "{what}\nByabaye koko hafi yanyu?\n1. Yego, ndabyemeza\n2. Oya, simbibona",
    v_ok: "Murakoze. Igisubizo cyanyu cyakiriwe. Gifasha abatabara ariko ntigisobanura ko ikibazo cyemejwe cyangwa cyafunzwe.", v_own: "Ntimushobora kwemeza ikibazo cyanyu.", v_dup: "Mwamaze gusubiza kuri iki kibazo.",
    v_closed: "Iki kibazo cyarafunzwe.", v_limit: "Mwarengeje umubare w'ibisubizo ku munsi.",
    cancel: "Ikibazo cyahagaritswe.", invalid: "Amahitamo siyo. Ongera ugerageze.", ask_ref: "Andika nimero y'ikibazo (urugero 231):", nf: "Nta kibazo kiboneka kuri iyi telefone.",
    status: "Ikibazo {ref}\n{cat}\nAho kigeze: {status}\nGikurikiranwa na: {inst}", sevs: ["Giteje akaga", "Gikomeye", "Gito"],
    statuses: { RECEIVED: "Cyakiriwe", ASSIGNED: "Cyoherejwe", IN_PROGRESS: "Kiri gukemurwa", RESOLVED: "Cyakemutse" },
  },
  fr: {
    main: "CIVIS urgences\n1. Signaler un incident\n2. Suivre un signalement\n3. Confirmer un signalement",
    cat: "Que s'est-il passe?", province: "Choisir la province:", district: "Choisir le district:", sector: "Choisir le secteur (ou tapez le nom):", more: "0. Plus", nomatch: "Introuvable.",
    ask_sector: "Tapez le nom du secteur:", ask_cell: "Tapez le nom de la cellule (0 = passer):", ask_land: "Village ou repere proche (0 = passer):",
    sev: "Gravite?\n1. Danger immediat\n2. Serieux\n3. Mineur", inj: "Y a-t-il des blesses?\n1. Oui\n2. Non\n3. Je ne sais pas",
    confirm: "Envoyer?\n{summary}\n1. Envoyer\n2. Annuler",
    sent: "Merci. Signalement {ref} envoye a {inst}. Vous recevrez des SMS.", dup: "Merci. Signalement {ref} recu. D'autres l'ont signale; {inst} s'en occupe.",
    limit: "Limite quotidienne atteinte. Reessayez demain.",
    gate: "Signalement {ref} ({cat}) recu. Statut: {status}. Traite par {inst}.\nSignaler un autre incident?\n1. Oui, continuer\n2. Non, quitter", bye: "Merci. Vous recevrez des SMS.",
    v_pick: "Choisir un incident a confirmer:", v_none: "Aucun signalement ouvert a verifier ici.", v_ask: "{what}\nCela s'est-il vraiment passe pres de vous?\n1. Oui, je confirme\n2. Non, je ne le vois pas",
    v_ok: "Merci. Reponse enregistree. Elle aide les secours mais ne confirme ni ne clot le signalement.", v_own: "Vous ne pouvez pas verifier votre propre signalement.", v_dup: "Vous avez deja repondu.",
    v_closed: "Ce signalement est deja clos.", v_limit: "Limite quotidienne atteinte. Reessayez demain.",
    cancel: "Signalement annule.", invalid: "Choix invalide. Recomposez.", ask_ref: "Entrez votre numero de reference (ex. 231):", nf: "Aucun signalement pour ce numero.",
    status: "Signalement {ref}\n{cat}\nStatut: {status}\nTraite par: {inst}", sevs: ["Dangereux", "Serieux", "Mineur"],
    statuses: { RECEIVED: "Recu", ASSIGNED: "Assigne", IN_PROGRESS: "En cours", RESOLVED: "Resolu" },
  },
};
export const fill = (s: string, v: Record<string, string>) => s.replace(/\{(\w+)\}/g, (_, k) => v[k] ?? "");
