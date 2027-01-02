# DeckTerm — přehled vývoje a stav projektu

> **Datum:** 2026-05-29 · **Nejnovější delta 2027-01-02 viz sekce 0u**, starší delty následují pod ní (mezi nimi: QoL 2026-10-12 a tmux 3.8 2026-10-13 jsou v `docs/handoffs/` a v OpenKnowledge)

## 0u. Delta 2027-01-02 — šestadvacet kandidátů na vydání, produkce běží na `1.0.0-rc.26`

Mezi 13. prosincem 2026 a 2. lednem 2027 vyšlo šestadvacet číslovaných kandidátů na vydání (release candidate, zkratka „rc“), `1.0.0-rc.1` až `1.0.0-rc.26`. Každý je na GitHubu předběžné vydání (pre-release) s archivem `deckterm-<verze>.tar.gz`, souborem kontrolních součtů `SHA256SUMS` a podpisem původu (attestation); vydává ho workflow `release.yml`, když se do repozitáře pošle značka verze. K 2. lednu 2027 běží produkce na `1.0.0-rc.26`, takže všechno ze sekce 0v i ze starších delt níže je v produkci; oddělení uživatelů a přihlášení firemním účtem zůstávají vypnuté, dokud je správce serveru nezapne. Větev `dev` je produkce plus změny z oddílu „Unreleased“ v `CHANGELOG.md`, které čekají na další vydání. Níže je, co kandidáti přinesli navíc oproti 0v; podrobnosti po verzích jsou v `CHANGELOG.md`.

- **Instalace s průvodcem.** `bash scripts/install.sh --guide` se sám zeptá, jak se k DeckTermu lidé dostanou (tým za Cloudflare Access, jeden člověk přes Cloudflare Tunnel, nebo firma s Microsoft Entra ID), ukáže plán a instaluje až po posledním „ano“. Návod k instalaci začíná stažením pojmenovaného vydání, které se ověří příkazem `sha256sum`.
- **Povýšení a návrat hlídají pomocníka s právy roota.** `upgrade.sh`, `rollback.sh` i nové spuštění instalátoru řeknou, když nainstalovaný pomocník není kopie z běžícího vydání a jaký krok zbývá; zastavené povýšení řekne, kde hledat důvod. Oddělení uživatelů zapne `scripts/isolation-on.sh`: nejdřív projde kontroly a při první chybě nic nezapíše.
- **CI zkouší i firemní instalaci.** Úloha `fresh-install-guide` projde instalaci s průvodcem od první otázky po běžící službu, `fresh-install-isolation` firemní instalaci s přihlášením a oddělením uživatelů, dva kolegy s vlastními účty, povýšení a návrat.
- **Server s omezeným internetem.** Návod k instalaci má oddíl 9.5: která spojení DeckTerm potřebuje dovnitř a ven a jak dostat Bun na server bez přístupu k internetu.
- **Správcovské příkazy nečtou cizí nastavení.** Instalátor, doctor, záloha a skripty, které nasazují vydání, už nenechají Bun načíst `bunfig.toml` nebo `.env` ze složky, ve které je někdo spustí. Setup už nedokáže změnit nastavení tak, aby server oslabil.
- **Stavová složka mimo panely.** Panely Soubory, hledání a Git nevydají stavovou složku DeckTermu (databázi, soubor s tokenem, zálohy), ani když leží uvnitř povolené složky, a nepřejmenují ani nesmažou složku, která ji obsahuje. Před ostatními lidmi ji úplně chrání až oddělení uživatelů.
- **Přísnější vstup na server.** Režim `cloudflare-tunnel` pro jednoho člověka odmítne požadavek, který nenese jméno člověka; odběr push notifikací se přijme jen s adresou push služby prohlížeče; požadavek s nesmyslnou hlavičkou `Host` dostane prosté „400“ a nečekaná chyba už neukáže vývojovou stránku Bunu se zdrojovým kódem. Plná tabulka rozběhnutých firemních přihlášení už neodmítá nová přihlášení: nejstarší rozběhnuté uvolní místo.
- **Telefon.** Sheet Compose bere fotky z fotoaparátu nebo galerie (až čtyři na zprávu, velkou fotku prohlížeč nejdřív zmenší); „Select text“ ukáže obsah terminálu jako text, který jde označit úchyty telefonu. Sheety vyjíždějí zdola, malé ovládací prvky mají dotykovou plochu aspoň 44 × 44 px a tlačítka u souboru v panelu Soubory jsou vidět stále; se systémovým omezením pohybu se nic nehýbe.
- **Jména sezení a serverů.** Sezení s agentem nese titulek, který mu dal agent, takže víc agentů v jedné složce jde rozlišit. Volitelné `DECKTERM_INSTANCE_NAME` pojmenuje server v titulku záložky prohlížeče a v liště, aby příkaz neodešel na špatný server.
- **Nahrávání souborů.** Nahrávání po pomalém spojení se už neutne po 30 s (končí až po 30 s bez jediného bajtu, nebo celkem po 6 minutách, u souborů v panelu Soubory po 15). Odmítnuté nahrání dostane odpověď hned, nahrání nesáhne na složku stejného jména a obrázek se uloží, jen když jeho první bajty odpovídají ohlášenému typu.
- **Každodenní opravy.** Pomalá odpověď (git na velkém repozitáři, Setup, přihlášení) se už neztratí po 10 s ticha; fetch, pull nebo push na vzdálený repozitář, který neodpovídá, skončí po 30 s; písmeno s diakritikou, které přišlo ve dvou kusech, se už neukáže jako „�“; zkratky stránky neberou klávesy psané do textového pole.
- **Lehčí stránka a novější knihovny.** Stránka stahuje jen 87 ikon, které používá, místo celé sady Lucide (asi 7 KB místo 100 KB). Sada ikon, písmo terminálu, náhradní zobrazení rozdílů, části editoru souborů a framework Hono jsou na novějších verzích.
- **Přihlášení firemním účtem a zálohy (`1.0.0-rc.14`).** Rozdělané přihlášení firemním účtem se drží v šifrované cookie v prohlížeči člověka místo ve společné tabulce na serveru, takže ho cizí požadavky nevytlačí; restart DeckTermu ukončí přihlášení rozdělaná v tu chvíli. Limity pokusů o přihlášení počítají přesněji: k přihlášení se posílá jen navigace (skript nebo obrázek bez přihlášení dostane „401“), klient s IPv6 se počítá po síti /64, návrat od poskytovatele přihlášení se počítá, jen když nese vlastní rozdělané přihlášení, a prohlížeč, ve kterém se člověk už dřív přihlásil, má po vyčerpání přídělu své adresy 20 pokusů za minutu navíc pro tu osobu. Počet záloh k ponechání musí být celé číslo aspoň 1 a texty první instalace říkají, co dělat po neúspěchu.
- **Bun 1.4.5 a smazání úlohy (`1.0.0-rc.15`).** DeckTerm jmenuje jako své běhové prostředí Bun 1.4.5 (dřív 1.3.5); verze od 1.4.4 opravují dvě bezpečnostní chyby, které ohlásili autoři Bunu. Upgrade DeckTermu Bun neaktualizuje: návod k instalaci říká nejdřív aktualizovat Bun, potom DeckTerm, a `scripts/doctor.sh` varuje, dokud běží jiná verze. Znak NUL v hledaném textu nebo v hodnotě, která jde do gitu, dostane prosté „400“ dřív, než se spustí program. Smazání úlohy odstraní celou její složku; dřív mohlo odpovědět, že je hotovo, a zbytek složky nechat ve stavové složce DeckTermu, když jiný proces ve stejnou chvíli mazal některý její soubor.
- **Kontroly verze Bunu a drobné opravy (`1.0.0-rc.16`).** `upgrade.sh` si z ověřeného archivu přečte, jaký Bun nové vydání jmenuje, a odmítne ještě před rozbalením, když je na serveru jiná verze (`--with-installed-bun` pokračuje i tak); `rollback.sh` po návratu řekne, když Bun na serveru není verze, kterou jmenuje vydání, ke kterému se vrátil; `tests/unit-gate.sh` stejně odmítne pustit testy na jiném Bunu, než jaký jmenuje `.bun-version`. Zámek stavové složky se drží sám, dokud ho proces neuvolní nebo neskončí. Když složka zmizí mezi kontrolou cesty a spuštěním gitu, panel Git dostane běžnou chybu gitu místo chyby serveru. Sada ikon (Lucide 1.94) a režim YAML v editoru souborů jsou na novějších verzích; žádná ikona stránky se nekreslí jinak.
- **Přidání kolegy přes Cloudflare Access a strop nastavení (`1.0.0-rc.16`).** V režimu Cloudflare Access uvidí člověk, který prošel přihlášením, ale v DeckTermu nemá účet, kartu se svým e-mailem a ID; ID pošle vlastníkovi a ten ho přidá v Settings → Users jedním formulářem (návod k instalaci, oddíl 1.8). Co si jeden člověk uloží do nastavení, má celkový strop (200 klíčů, 256 KiB textu JSON): zápis, který by ho překročil, server odmítne a stránka to jednou řekne; mazání a zmenšování projde vždy. Člověku bez účtu server už nesdělí e-mail nastaveného vlastníka. Nastavení, které server odmítne, už nezastaví ukládání těch dalších.
- **Konec přihlášení na Cloudflare Access a oddělení uživatelů přidané dodatečně (`1.0.0-rc.17`).** Když přihlášení přes Cloudflare Access skončí při otevřené stránce, stránka to řekne („Your sign-in has ended“) a nabídne jediný krok, „Reload page“, který vede přes přihlášení zpět; terminály na serveru běží dál a terminál, který se kvůli tomu nemůže znovu připojit, to řekne místo deseti marných pokusů. Oddělení uživatelů jde přidat i na server, který byl nainstalován bez něj: `bash scripts/install.sh --isolation` tam nic nezmění, odmítne, s čím oddělení nemůže fungovat, a vypíše, co zbývá (návod k instalaci, oddíl 7). Formulář „Add a person“ odmítne ID, které nemůže pocházet z Cloudflare Access, a e-mail vložený omylem odmítne dřív, než cokoli odešle.
- **Neuložená práce se neztrácí (`1.0.0-rc.18`).** Čtyři opravy míst, kde šlo při běžné práci přijít o neuložený text nebo neuložené změny. Zahodit, Stage a Unstage v panelu Git berou jméno souboru doslova, takže soubor se závorkou nebo hvězdičkou v názvu (`[id].tsx`) už nezasáhne sousední soubory. Text napsaný během ukládání zůstane v editoru označený jako neuložený, v jednu chvíli běží jen jedno uložení a otázka „soubor se změnil na disku“ pracuje s textem, který editor drží ve chvíli, kdy se ukáže. Otevření jiného souboru v okně editoru se nejdřív zeptá, stejně jako zavření, a prohlížeč varuje před opuštěním stránky s neuloženým textem. Tlačítka Přijmout u konfliktu berou za značky jen řádky přesně ve tvaru, jaký píše Git; soubor, který jde číst víc způsoby, tlačítka nedostane (`docs/plans/2026-12-23-unsaved-work-fixes.md`).
- **Zahodit se nejdřív podívá, hledání obchází vlastní složku, historie Gitu ukazuje pravá jména (`1.0.0-rc.19`).** Šest oprav běžné práce. Zahodit v panelu Git se před jakoukoli změnou podívá, co stojí v cestě: soubor, odkaz nebo neprázdná složka na místě toho, co má Git obnovit, už nezmizí; celý požadavek se odmítne s větou, co překáží, a smazání takového nesledovaného souboru z panelu odstraní jen ten soubor. Nesledovanou složku, která je sama repozitářem, Zahodit nesmaže a řekne to. Hledání ze složky, ve které leží stavová složka DeckTermu (typicky domovská), už neztrácí výsledky kvůli záznamům terminálů, a hledání spuštěné ve složce jménem `build`, `dist` nebo `out` ji prohledá. Historie Gitu ukazuje soubory s diakritikou, uvozovkami nebo zpětným lomítkem pod pravým jménem, otevře historii souboru jako `[...slug].tsx` a chybu ukáže jako chybu místo prázdného seznamu (`docs/plans/2026-12-23-discard-search-history-fixes.md`). Knihovna pro záložní zobrazení rozdílů je na verzi 3.8.17.
- **Session je ukončená, až když opravdu skončila; monitor serveru (`1.0.0-rc.20`).** End, zavření záložky, časovače i odebrání přístupu člověku zapíšou session jako ukončenou teprve po důkazu, že se zastavila. Když se zastavení nepovede, session zůstane v seznamu, dá se ukončit znovu a DeckTerm to zkouší sám po 1 minutě, po 5 minutách a pak každých 15 minut. Zakázání člověka nebo pozastavení jeho propojení s unixovým účtem zavře jeho otevřené terminály hned, i bez oddělení uživatelů, a Settings → Users ukazuje u každého člověka počet běžících sessions a v seznamu všechny běžící sessions, i ty, ke kterým není připojený žádný terminál. Propojený pohled (linked view) se po restartu neotevře znovu a jeho session už neběží dál neviděná; start serveru zastaví session, jejíž terminál skončil dřív (`docs/plans/2026-12-24-session-end-proof.md`). Nový monitor serveru je vypnutý, dokud správce nenastaví `DECKTERM_HOST_MONITOR=auto`; potom lišta ukazuje vytížení grafických karet a okno Monitor grafy karet, procesorů, paměti, disků a sítě, kdo karty drží, běhy v čase, spotřebu energie a co potřebuje pozornost (`docs/plans/2026-12-22-host-monitor-design.md`). Dále: dotaz na unixový účet, který selže, už nepozastaví propojení ani neukončí sessions; Setup už nevypne ověřování podepsaného tokenu Cloudflare na serveru, který ho vyžaduje; a server nainstalovaný z gitu na předběžném vydání se zase umí povýšit na pozdější vydání.
- **Vypnutý účet nedostane nic; pořadí kontrol při otevření terminálu; zbytek monitoru serveru (`1.0.0-rc.21`).** Člověk, jehož účet je vypnutý, dostane od každé adresy API stejné odmítnutí (403 `user_disabled`) dřív, než se z požadavku cokoli přečte nebo udělá; otevřené zůstávají jen odpověď o zdraví a o stavu, u firemního přihlášení i dotaz, kdo je přihlášen, a odhlášení. Stránka to řekne jednou („You cannot use DeckTerm right now“), přestane se serveru ptát a nabídne jediný krok, „Reload page“; záznam auditu má za takové pokusy řádek „Use a turned-off account“, nejvýš jeden za deset minut u změny a jeden za hodinu u čtení. Při otevření terminálu se nejdřív rozhodne o přístupu a teprve potom se session obnovuje; obnova, která trvá déle než 8 sekund, skončí odpovědí, po které to stránka zkusí znovu, a při oddělení uživatelů se před připojením ověří unixový účet (`docs/plans/2026-12-26-turned-off-account.md`). Monitor serveru, vypnutý, dokud ho správce nezapne, nově říká, co všechno na serveru čte a jak často, dá se pozastavit souborem, který určí hostitel, a kde hostitel definuje modelové služby, ukáže je na záložce Services; jejich ovládání je vypnuté, dokud správce nenastaví `DECKTERM_HOST_SERVICES` (`docs/plans/2026-12-25-host-monitor-services-design.md`). Dále: údaj Disk v liště počítá stejně jako `df` a varuje od 91 %.
- **Srozumitelné odmítnutí, když neběží oddělená jednotka tmux; alias jménem `codex` nebo `claude` už nerozbije nový terminál; opravy ovládání služeb (`1.0.0-rc.22`).** Kde server tmux běží ve vlastní jednotce (`TMUX_REQUIRE_EXTERNAL_SERVER=1`) a ta jednotka neběží, řekne stránka při otevření nového terminálu, že server tmux neběží a že jeho jednotku musí spustit správce; dřív ukázala jen „Internal server error“. Uživatel API dostane odpověď 503 s důvodem `tmux_server_not_running` a stejně odpoví spuštění úlohy. Návod k nasazení (`deploy/README.md`) nově říká, že se ta jednotka spouští až po zastavení služby a po ukončení starého serveru tmux a že přechod na ni jednou ukončí běžící session. Nový terminál už nezačíná chybou „syntax error near unexpected token“, když má člověk ve svém shellu alias jménem `codex` nebo `claude`; alias zůstává, jak si ho nastavil. Ovládání služeb v monitoru serveru, vypnuté, dokud ho správce nezapne, drží svůj návrh i ve vzácných soubězích: konec akce, který už oznámil seznam, zůstává koncem, každá akce má v záznamu auditu jeden konec, a dokud nejdou přečíst řádky záznamu z doby před startem serveru, pošle se jen zastavení (`docs/plans/2026-12-25-host-monitor-services-design.md`). Na telefonu sahají listy Monitor, Setup, Tasks a Sessions až ke spodnímu okraji, když tam nestojí lišta akcí ani přídavné klávesy.
- **Dva lidé v jednom prohlížeči, pravdivější panel Git, tišší vypnutý účet a čtení Gitu bez cizích programů (`1.0.0-rc.23`).** Kdo se v témže prohlížeči přihlásí po někom jiném, už po něm nic nevidí ani nepřevezme: poslední zprávy z okna pro psaní, naposledy použité složky i kopie nastavení v prohlížeči patří jen tomu, kdo je udělal, a odhlášení po člověku uklidí a vypne upozornění na tom zařízení. Zahodit v panelu Git je bezpečnější a říká pravdu: soubor, o kterém Git zná jen jméno (`git add -N`), se nevyprázdní, smazaný soubor připravený k zápisu jde vrátit, submodul, holý repozitář a soubory cizího repozitáře uvnitř složky se odmítnou s větou, a když není co zahodit, stránka to řekne a načte seznam znovu. Věta o chybě zmizí, jakmile se další akce povede, a pohled Source Control v režimu IDE ukáže, proč se nepovedlo připravení, odložení, stažení nebo odeslání změn. Stránka člověka s vypnutým účtem už neposílá nic, co server odmítne, ani z otevřeného Monitoru, palety a Souborů, a jeho terminály si nechají poslední výstup (`docs/plans/2026-12-26-turned-off-account.md`). Historie terminálu se po restartu ani po novém připojení neopakuje a načtení stránky samo neukládá složky. **Zabezpečení:** nic, co panel Git z repozitáře jen čte (stav, historie, rozdíly, soubory, odložené změny, větve), už nespustí program, který pro ověřování podpisů určí nastavení samotného repozitáře; na serveru s oddělením uživatelů to začne platit, až správce znovu spustí krok s právy roota z tohoto vydání. Monitor serveru, vypnutý, dokud ho správce nezapne, nově ukazuje, kdo má karty rezervované, podle souboru, který určí hostitel (`docs/plans/2026-12-26-host-monitor-slot-design.md`), a program, který čte karty, skončí s DeckTermem i tehdy, když je DeckTerm ukončen bez zastavení.
- **Cesta k souboru nesmí opustit povolené složky; čtení Gitu nic nestahuje; pravdivější rozdíly (`1.0.0-rc.24`).** **Zabezpečení, servery bez oddělení uživatelů:** cesta, kterou odkaz vede mimo povolené složky (`ALLOWED_FILE_ROOTS`), se odmítne vždy stejnou odpovědí, ať venku něco je, nebo ne, a to i když se do povolených složek zase vrátí; odmítne se i cesta, která začíná venku a dovnitř vede odkazem (výjimku má domovská složka služby). Platí to pro Soubory, hledání, nahrazování, nahrávání, Git, úlohy a počáteční složku terminálu; přes odkaz ven nejde nic uložit ani nahrát. Kdo takový odkaz potřebuje, přidá ho do `ALLOWED_FILE_ROOTS` (`docs/security-model.md`). **Zabezpečení, Git:** nic, co panel Git, pohled Source Control a rychlé otevření z repozitáře jen čtou, už nespustí stahování; v repozitáři staženém jen zčásti (`git clone --filter`) ukáže panel to, co je na disku serveru, a řekne, že zbytek stáhne Git v terminálu. Souhrn změn pro kontrolora úlohy se čte stejně opatrně. Když nejde přečíst jedna strana rozdílu, stránka řekne proč, místo aby ji ukázala prázdnou, a editor při uložení přes změněný soubor netvrdí, že soubor zmizel, když jen nejde přečíst. Název nového souboru může začínat dvěma tečkami. Při oddělení uživatelů najde Zahodit i soubory, které nastavení repozitáře skrývá, a historie ukáže soubory slučovacího commitu i v repozitáři s identifikátory SHA-256; část těchto oprav začne platit, až správce znovu spustí krok s právy roota z tohoto vydání.
- **Povolené složky, které neexistují, neotevřou nic; pravdivější historie, větve a karty v IDE; novější knihovny (`1.0.0-rc.25`).** **Zabezpečení, servery bez oddělení uživatelů:** když neexistuje žádná ze složek v `ALLOWED_FILE_ROOTS`, odmítne se každá cesta; dřív je zastoupila domovská složka služby. `ALLOWED_FILE_ROOTS=/` znamená všechny složky, jen Koš potřebuje ještě jinou, jmenovanou vedle ní, a stránka to řekne. Historie souboru neukazuje celý soubor jako přidaný, když je seznam zkrácený, ani když je repozitář stažený jen s částí historie (`--depth`). Seznam větví patří složce, ve které panel Git je, a větev se přepne jen v ní. Karta souboru nebo rozdílu v režimu IDE po načtení stránky zmizí jen tehdy, když soubor není nebo ho člověk číst nesmí; jinak řekne proč a po výběru se načte znovu. Uložení nastavení bez odpovědi se po 20 sekundách vzdá a nezdrží další. S panelem Git se při změně složky vyprázdní i rozdíl a výběr souboru, a když po Zahodit zůstane něco na disku, stránka to řekne. Terminál, kterému se jako počáteční složka zadá soubor, začne ve složce, kde soubor leží. Přihlašovací token Cloudflare Access, který není objekt JSON, dostane odmítnutí 401 místo chyby serveru. Monitor serveru, vypnutý, dokud ho správce nezapne, má tři záložky místo šesti (Overview, Runs, Server): Overview na jedné obrazovce ukazuje, co běží na kterých kartách teď a co na nich běželo dřív, a podrobnosti se v širokém okně otevřou po straně (`docs/plans/2026-12-29-host-monitor-one-screen-design.md`).
- **Tři opravy před verzí 1.0 (`1.0.0-rc.26`).** Když se při načtení stránky nepodaří přečíst seznam běžících terminálů, stránka to zkusí znovu po jedné a po třech vteřinách a pak to řekne a nabídne nové načtení; dřív otevřela nový terminál a běžící neukázala. Použít nebo zahodit odloženou změnu (stash) v panelu Git i v pohledu Source Control neudělá nic, když se seznam odložených změn mezitím změnil, a ukáže ho znovu; dřív se mohla použít nebo zahodit jiná. Větev, jejíž protějšek na vzdáleném serveru někdo smazal, má zase své jméno a jde znovu odeslat. Příručka provozu navíc říká, co se stane, když systém ukončí program pro nedostatek paměti.

## 0v. Delta 2026-12-12 — příprava na firemní server (dnes v produkci)

Od 11. prosince 2026 se DeckTerm chystá na sdílený firemní server: víc lidí, každý pod svým účtem, přihlášení firemním účtem. Vše níže vyšlo v kandidátech na vydání `1.0.0-rc.1` až `1.0.0-rc.12` a běží v produkci (sekce 0u); oddělení uživatelů a přihlášení firemním účtem zůstávají vypnuté, dokud je správce serveru nezapne.

- **Instalace jedním příkazem.** `scripts/install.sh` nainstaluje DeckTerm na čistý stroj, umí povýšení a návrat verze a denní zálohu; úloha `fresh-install` v CI to dokazuje na čistém stroji. Návod: `docs/install-dedicated-server.md`.
- **Oddělení uživatelů (per-user isolation).** Terminály, soubory, git i hledání každého člověka běží pod jeho vlastním unixovým účtem přes malého pomocníka s právy roota (`scripts/broker/`). Sezení přežijí restart služby; co v tomto režimu zatím nejde, to řekne jednou větou. Úloha `isolation-e2e` v CI to zkouší na dvou skutečných účtech. Vypnuto, dokud ho správce serveru nezapne.
- **Přihlášení firemním účtem Microsoft (Entra ID).** Vlastní přihlášení DeckTermu přes OpenID Connect, správa lidí v Nastavení, předání role vlastníka z příkazové řádky. Zapíná se nastavením; bez něj se nic nemění.
- **Pravidlo pro správce.** Správce cizí sezení vidí a může je ukončit, ale neotevře je.
- **Nový vzhled „Session signals“.** Neutrální barvy, jantarová jen tam, kde agent čeká na člověka; logo. Přichází po částech, každou vlastník nejdřív vidí na obrázku.
- **Chyby z běžného používání.** Git panel z podsložky repozitáře, koš, hledání a nahrazování, dlaždice, paleta příkazů.
- **Instalace i s firemním přihlášením.** Jeden příkaz nastaví i přihlášení firemním účtem (klíč a certifikát ze souborů); úloha `fresh-install-signin` v CI to zkouší na čistém stroji proti zástupnému přihlašovacímu serveru.
- **Auditní záznamy.** Vlastník a správci je čtou v Nastavení a stáhnou jako CSV nebo JSONL; změna přes panely Soubory a Git se zapíše dřív, než se provede.
- **Soubory bez tiché ztráty.** Nahrání přes existující jméno se zeptá (ponechat oba, nebo starý do koše), uložení přes soubor změněný na disku ukáže obě verze, hromadné nahrazení má Zpět.
- **Provoz.** `/api/health` hlásí poruchu jen tehdy, když nejde zapisovat do databáze nebo stavové složky nebo chybí pomocník; zastavení služby nechá doběhnout rozdělané požadavky a otevřené stránky se hned připojí znovu; nastavení se kontroluje při startu a špatná hodnota start odmítne jednou větou.
- **Udělená složka přes odkaz.** Při oddělení uživatelů funguje složka dosažená přes symbolický odkaz jen tehdy, když ten odkaz nemohl podstrčit jiný účet.
- **Tasks zmrazené.** Dvě opravené chyby; stránka se na úkoly ptá jen při otevřeném panelu.
- **Méně dotazů na server.** Stránka obnovuje seznam sezení na signál serveru, hned po odpovědi na odeslaný řádek, jinak nejvýš jednou za 5 s při výstupu a jednou za 15 s; při osmi terminálech spouští server pětinu až čtyřiadvacetinu procesů co dřív (`web/telemetry-refresh.js`, měření `tests/measure-polling.ts`).
- **Limity na osobu.** Při oddělení uživatelů běží sezení každého člověka ve vlastní systémové skupině (slice) s limitem paměti, počtu procesů a podílu procesoru; výchozí hodnoty zapíše instalační krok s právy roota a správce je může změnit (`docs/install-dedicated-server.md`). Úloha `isolation-e2e` v CI čte platné limity přímo z jádra.
- **Pojistky proti zahlcení.** Záznam výstupu terminálu drží na disku nejvýš asi 16 MiB, i při oddělení uživatelů (tam ho ořezává přímo program, který ho pod účtem člověka zapisuje; úloha `isolation-e2e` v CI to zkouší zahlcením 48 MiB se dvěma skutečnými účty), tmux, který neodpovídá, už nezasekne seznam sezení ani start, a prohlížeč, který nestíhá výstup, je odpojen a připojí se znovu. Limit terminálů na osobu nikdy nepřekročí limit celého serveru; nová instalace má 40 na server a 10 na osobu.
- **Výstup terminálu je nedůvěryhodný vstup.** Značku „agent skončil“ server pustí dál až po ověření, že proces agenta opravdu skončil; oznámení „čeká na vstup“ chodí nejvýš jednou za 10 s na terminál (`docs/security-model.md`, část 8.3).
- **Srozumitelná odmítnutí.** Každé odmítnutí, které člověk může potkat, je jedna věta: co se stalo, co může udělat a kdo to umí napravit; žádné kódy ani „HTTP 403“ (`web/access-denied.js`).
- **Obnova na čistém stroji.** `scripts/restore-state.ts new-machine` vrátí zálohu na novou instalaci stejné verze, původní prázdný stav nechá vedle a všechny odhlásí; úloha `fresh-install-restore` v CI projde instalaci, zálohu, ztrátu stroje a obnovu.
- **Unixová práva pod kontrolou správce.** Při oddělení uživatelů rozhodují o tom, kam se člověk dostane, práva jeho unixového účtu. Setup správci ukáže, kde se liší od toho, co DeckTerm udělil: udělená složka, do které účet nesmí, složka nebo domov otevřený všem účtům, složka čitelná účtem člověka, který ji nedostal (`backend/services/unix-wall.ts`, `docs/install-dedicated-server.md`, část 7).
- **Nastavení patří člověku.** Nastavení, uložené příkazy (seznam `$` v paletě) a naposledy otevřené složky jsou uložené na serveru u člověka, ne u přihlášení ani v prohlížeči: jeden člověk má jednu sadu z každého zařízení a dva lidé v jednom prohlížeči si je nevidí. Změna seznamu se posílá jako změna, takže si dvě záložky nic nepřepíšou; zápis stránky otevřené pro někoho jiného server odmítne a stránka vyzve k obnovení (`backend/services/person-settings.ts`, `web/settings-store.js`, `web/person-lists.js`, návrh `docs/plans/2026-12-12-one-identity-key-design.md`).
- **Jedno písmo, jedna stupnice a chyba agenta jako vlastní stav.** Texty rozhraní čtou velikost z jedné stupnice sedmi velikostí (nic menšího než 11 px), ve dvou rodinách písma a třech tloušťkách; třetí barva skupin dlaždic je tyrkysová. Session, jejíž agent ohlásil chybu, je v panelu Agents, v IDE a v seznamu Sessions vlastní stav „Error“ mezi „Needs you“ a „Done“ (`docs/plans/2026-12-12-session-signals-look.md`, části 7 a 8; vlastník je vybral 13. 12.).
- **Pravidla obrazovky čtou Claude Code 2.1.346.** Na šířce telefonu vypustil Claude z patičky formuláře s otázkou nápovědu k šipkám, pravidla ho četla jako „idle“ a telefon schoval tlačítka odpovědí. Nové pravidlo `deckterm_blocked_form_narrow` ve `backend/agent-rules/claude.toml` a třináct nahraných obrazovek Claude Code 2.1.346 a Codexu 0.177.1 v `backend/fixtures/agent-screens/`.
- **Kopie do schránky jen z terminálu, na který se díváš.** Program v terminálu může požádat o kopii do schránky (řídicí kód OSC 52; používá ho i tmux spuštěný uvnitř terminálu). DeckTerm ji vezme jen z terminálu v popředí, nejvýš jednou za sekundu a do 200 kB, a ukáže oznámení se jménem terminálu a počtem znaků; pokus z jiného terminálu zahodí s tichým oznámením. Přečíst si schránku program nemůže: žádný tmux, který DeckTerm spouští, na takový dotaz neodpoví, a tmux běžící z dřívějška dostane stejné nastavení při startu serveru. Vypíná se v Nastavení, Terminal („Let programs copy to the clipboard“; `web/terminal-clipboard.js`, návrh `docs/plans/2026-12-12-terminal-clipboard-design.md`). Na tmuxu bez volby `get-clipboard` (3.4) se kopie z tmuxu vnořeného v terminálu do prohlížeče nedostane.
- **Odmítnutí říká proč, a Setup nabízí jen tomu, kdo ho smí měnit.** Když server odmítne připojení k terminálu, stránka se jednou zeptá proč a místo opakovaného připojování ukáže větu s důvodem. Tlačítko „Open Setup“ u odmítnuté složky vidí jen ten, komu server Setup dovolí (vlastník a správci; na vývojové instalaci a v tunelu pro jednoho člověka každý), ostatní čtou, kdo jim složku může přidat. O přístupu do Setupu rozhoduje jedna funkce (`backend/services/setup-access.ts`) a čte rozpoznaného člověka, takže později přidaný správce už není odmítnut.
- **Nabídka „Resume“ mizí až po skutečném konci agenta.** Značku „agent skončil“ umí do terminálu vytisknout každý program; nabídku pokračování už nesmaže ona, ale až ověření, že proces agenta opravdu skončil (`backend/services/agent-done-gate.ts`, `agent-resume-writes.ts`).
- **Stav agenta z jeho vlastního hlášení.** Agent umí sám ohlásit, jestli pracuje, čeká na odpověď, nebo skončil (řídicí kód OSC 7501; dnes ho posílá Codex 0.177.1, Claude Code se zatím jen ptá, jestli mu terminál rozumí). DeckTerm to hlášení bere jako hlavní zdroj stavu a čtení obrazovky nechává jako zálohu; když obrazovka říká „čeká na tebe“, vyhrává ona. Hlášení je jen informace pro odznaky: nikdy na něj neodpovídá a neukončuje jím krok úlohy (`backend/program-status.ts`, `backend/agent-status.ts`, návrh `docs/plans/2026-12-12-agent-reported-status-design.md`).
- **Karta „agent čeká na tebe“ na telefonu.** Když se Claude Code nebo Codex zastaví s otázkou, telefon a tablet ukážou nad rychlými odpověďmi kartu s celou otázkou a jedním tlačítkem na každou volbu. Karta ukáže otázku celou, nebo se neukáže vůbec (useknutá otázka by mohla schovat začátek příkazu). Odpověď server odmítne, když otázka na obrazovce už není, a s otevřenou klávesnicí se karta složí do jednoho řádku (`backend/needs-you-card.ts`, `backend/needs-you-answer.ts`, `web/needs-you-card.js`, plán `docs/plans/2026-12-12-needs-you-card.md`).
- **Vložení víc řádků jako jeden blok.** Stránka dřív nevěděla, že terminál umí vložený text ohraničit (bracketed paste), a víc řádků posílala jako psané klávesy, takže první řádek mohl odejít dřív, než člověk stiskl Enter. Server to teď každé stránce řekne při připojení a po každém přehrání historie (`backend/services/terminal-replay.ts`, plán `docs/plans/2026-12-13-paste-mode-on-connect.md`).
- **Vlastní vzhled „Session signals“, části 1 až 14.** Barva znamená jen stav sezení, stav má svůj tvar v seznamech i na záložkách, horní lišta je klidná, okna a dialogy mají jednu stavbu a nic nepulzuje donekonečna. Pohyb má tři délky a tři křivky a s vypnutými animacemi v systému se nepřehraje (plán `docs/plans/2026-12-12-session-signals-look.md`).
- **Číslované verze.** První je `1.0.0-rc.1` (13. 12. 2026). Značka `v<verze>` na `main` spustí workflow `release.yml`: testy, balíček `deckterm-<verze>.tar.gz` s přibalenými balíčky, kontrolní součty, podpis původu (attestation) a vydání na GitHubu s oddílem z `CHANGELOG.md`. Server nainstalovaný instalátorem se na vydanou verzi dostane příkazem `scripts/upgrade.sh <verze>` a zpět příkazem `scripts/rollback.sh`.
- **Soupis cizího kódu.** `third-party-inventory.json` s kontrolou (`bun run vendor:check`), `SECURITY.md` a model hrozeb (`docs/threat-model.md`).
- **Kde číst dál:** audit `docs/audits/2026-12-11-project-upgrade.md`, plány `docs/plans/2026-12-12-*.md`, `docs/security-model.md`, `CHANGELOG.md`.

## 0w. Delta 2026-11-14 — operátorské session v panelu Agents (dnes v produkci)

Na přání vlastníka (14. 11. 2026) panel Agents, pohled Agents v IDE, štítek na telefonu a Sessions sheet ukazují i běžící **operátory**: dlouhé session Claude Code spuštěné přes `operator-tmux` mimo DeckTerm (vlastní unit, vlastní tmux server se systémovým tmux 3.4). Řádek má jméno, složku, stav (čeká na tebe / pracuje / nečinný z pravidel obrazovky) a štítek „operator“. Klik otevře terminál, který je k operátorovi jen připojený (klient systémového tmux spuštěný jako argv, bez přepisu do pipe logu); zavření ho jen odpojí. DeckTerm operátory nikdy nespouští, nezastavuje ani do nich nepíše. Návrh a plán: `docs/plans/2026-11-14-operator-sessions-panel{-design,}.md`.

## 0x. Delta 2026-10-22 — oprava mobilu + funkce z herdru (dnes v produkci)

Běh podle `docs/handoffs/2026-10-22-herdr-adoption-operator.md`; kontrakty v `docs/plans/2026-10-22-mobile-touch-repair-design.md` a `docs/plans/2026-10-22-agent-attention{-design,}.md`, revize mobilu v `docs/audits/2026-10-22-mobile-usability-review.md`.

- **M0 (mobil):** tah jedním prstem posouvá skutečnou historii (server podle stavu tmux pane pošle kolečko aplikaci s myší, šipky alt-screenu, jinak tmux copy-mode), úchyt + „↓ Latest“, psaní ve scrollu nejdřív vrátí na konec, fokus už neskáče po zavření klávesnice a pohled neskáče dolů při čtení. **F17:** dotykové psaní posílá každý znak jednou (velká písmena, mezery, IME slova).
- **S0 (bezpečnost):** shelly a tmux server už nedědí klíč Web Push ani nastavení služby (jeden testovaný deny-list, čištění běžícího tmux serveru).
- **S1a/S1:** stav agenta z obrazovky (pravidla z herdru, Apache-2.0, převedená na lineární čas; reálné fixtury Claude 2.1.308 / Codex 0.163): „čeká na tebe“ → jedna push notifikace s deep linkem na session.
- **S2:** panel Agents vlevo v běžném zobrazení (zapnutý, skrytelný, roztažitelný, souhrn + Next + skupiny podle projektu), pohled Agents v IDE, štítek na telefonu, „viděno“ sdílené přes server.
- **Přepínač panelu (2026-10-23, přání vlastníka):** panel Agents se skrývá a zobrazuje tlačítkem, které je vždy první vlevo nahoře v liště a v obou stavech zůstává na stejném místě. Nahradilo skrývací tlačítko v hlavičce panelu i připnuté tlačítko „Agents“ uprostřed lišty (akce zůstává v More, paletě a pod Ctrl+Shift+L). Test v `tests/agents-panel.spec.ts`.
- **S3:** obnova konverzace agenta jedním ťuknutím po pádu tmuxu nebo restartu (Claude `--session-id` přes vlastní wrapper, Codex `resume --last`/picker); nikdy automaticky.
- Brány: unit 2092/0, plná e2e 256/256 na 4174, Codex + adversariální review každé části.

## 0y. Delta 2026-07-05 — Traycer patterns HOTOVÉ (harness registry · A2A task messaging · tool telemetrie)

Kompletní implementace plánu `docs/plans/2026-07-04-traycer-patterns.md`
(tiered delivery Path A: Sonnet kóduje scoped slices, orchestrátor diff-review,
Codex per-slice na S6/S7 + integrované passy po fázi 2 a 3 — všechny nálezy opraveny).

**Fáze 1 — harness registry:** `backend/services/agent-harnesses.ts` (claude/codex
enabled, opencode/gemini data-only; fixed-argv `--version` probe, 60s cache),
task-runner deleguje validaci providerů (unknown/disabled → 400), `GET /api/harnesses`,
task form ukazuje živou dostupnost (`(unavailable)` disabled options).

**Fáze 2 — worker↔judge verdict loop + zprávy:** `verdict-r<N>.json` per-round
(soudce má cestu+schéma v promptu), zpracování pod per-task mutexem s přesným
D4 orderingem — PASS→complete, BLOCKED→needs-user, NEEDS_WORK→další kolo přes
`WORKER_PROMPT.md` s feedbackem (`maxRounds` konečně vynucen). Trigger: shell-integration
`agent-done` edge + terminal-exit fallback, idempotentní. `GET/POST /api/tasks/:id/messages`
— těla sanitizovaná při vzniku, doručení POUZE pointer-line do PTY (shell-inert komentář),
role-active gate, audit každého výsledku. Nové fd-safe IO primitivum `task-file-io.ts`
(O_NOFOLLOW+fstat, atomic write přes dir-fd) pro všechna čtení/zápisy v agent-writable
adresářích. UI: message timeline + compose v task detailu.

**Fáze 3 — strukturovaná tool telemetrie (S9 spike PASSED):** parser grammar
`tool;<name>;<b64>` (2KB cap před dekódem, strict validace, Traycer `toSummaryLine`
port — attribution v `THIRD_PARTY_NOTICES.md`), per-terminal `recentTools` ring
(50, 20/s flood drop, display-only), tooltip v signal badge, opt-in PreToolUse hook
`scripts/deckterm-agent-hook.sh` (vyžaduje `TMUX_BACKEND=1` — raw backend nemá ctty).

**Kritický vedlejší nález (S9):** tmux 3.4 `pipe-pane -o` TOGGLUJE — create→attach
sekvence pipe zavírala, takže shell-integration markery v tmux módu tiše mizely.
Opraveno (`#{pane_pipe}` check + per-session lock). Dev systemd unit dostal
`~/.local/bin` do PATH (probe `claude` binárky).

## 0z. Delta 2026-06-16 — VS Code-grade workspace HOTOVÝ (fáze 2 + 3 + 4)

**Fáze 2 — VS Code-grade git panel (na `dev`):** git-scm pure helpery, strom změn
(staged/changes/untracked, status písmena+barvy, hover akce), `@codemirror/merge`
split+inline diff editor, header sync akce (pull/push/fetch/stash) za capability
gatem, stash list (apply/pop/drop), amend toggle. Side fix: přidán `.prettierignore`
— quality-gate prettier hook expandoval minifikovaný `web/vendor/codemirror.js`
(33 → ~30k řádků) při každém editu.

**Fáze 3 — explorer⇄git dekorace + timeline + editor gutter (na `dev`,
impl plán `docs/plans/2026-06-16-vscode-phase3-explorer-git-timeline.md`):**

- **Backend `root` field** (`2ba8ead`): `GET /api/git/status` vrací absolutní git
  toplevel, aby šly mapovat porcelain (repo-relativní) cesty na absolutní.
- **Editor gutter** (`a7ebfce`): `@codemirror/merge` `unifiedMergeView`
  (`mergeControls:false`, jen change-bary) vs HEAD; edit/save/undo/selection
  ověřeny bez regrese; bez gutteru pro untracked/not-a-repo.
- **Explorer dekorace** (`ca5fea4`): sdílený `web/git-status-store.js` (cache +
  `refreshStatus` + listener) → `web/git-decorations.js` → status badge+barva na
  řádcích exploreru; reuse `statusLetter`/`statusClass` z `git-scm.js`.
- **Per-file timeline** (`8da0284`): „Timeline" tab v pravém panelu nad
  `GET /api/git/log?path=`; klik na commit → diff revize přes existující
  `renderMergeDiff`. Scope: current-path only; root/add diff fallbackuje na
  prázdnou stranu (jako prevRef se bere full hash předchozího log entry). Stránka žádá
  o 50 commitů; poslední řádek seznamu se vždy porovnává s rodičem commitu (`<sha>~1`)
  a server řekne, zda před ním něco bylo.
- Testy: `git-status-store.test.js`, `git-decorations.test.js`, `git-timeline.test.js`,
  `editor-git-gutter.test.js` (vše v `test:unit`), e2e `explorer-git-decorations.spec.ts`,
  `git-timeline.spec.ts`, `editor-git-gutter.spec.ts`. Full unit + 19 e2e zelené na 4174.
- **Orchestrace:** fáze 3 dělaná přes paralelní subagenty (Task 0‖C, pak A→B);
  návrh prošel Codex (gpt-5.5) druhým názorem (chytil root/add diff + rename scope).
  Pozn.: agent worktree izolace zde dala zastaralou bázi → tasky běžely v hlavním checkoutu.

**Fáze 4 — settings UI (na `dev`, impl plán
`docs/plans/2026-06-16-vscode-phase4-settings-ui.md`):**

- **Schema registry** (`web/settings-schema.js`, `0f780c8`): deklarativní
  `SETTINGS_SCHEMA` (13 nastavení, 7 kategorií) + pure helpery `searchSchema`/
  `categoriesOf`/`defaultsOf`/`coerceValue` — single source of truth pro UI i klíče.
- **env-info endpoint** (`3ecc556`): `GET /api/settings/env-info` — hardcoded
  allowlist, secrets vyloučené, path-valued config (`ALLOWED_FILE_ROOTS`,
  `DECKTERM_STATE_DIR`) coarsené (label+count) a přesné cesty jen za filesystem
  capability (`actorHoldsFilesystemCapability`, read-only bez audit-deny).
- **Settings okno + runtime** (`1ec1dd4`): VS Code two-pane SurfaceWindow (sidebar
  - search + controls ze schématu, read-only Server Config sekce), centrální
    `web/settings-runtime.js` aplikuje side-effecty i bez otevření okna; entry pointy
    v command palette + toolbaru.
- **Migrace** (`f1b7fb6`): 6 legacy localStorage klíčů → kanonické klíče přes
  `web/settings-migration.js` (presence-test, flush-před-flagem `settings.migratedV1`,
  žádný legacy fallback u konzumentů). Při tom opraven latentní bug: kolize
  `const Schema` napříč `<script>` tagy tiše abortovala settings-runtime.
  Pozn.: `terminal.autoCopy` default je teď `false` (schema = source of truth).
- Testy: `settings-schema/-ui/-runtime/-migration.test.js`, `foundation-env-info.test.ts`
  (vše v `test:unit`), e2e `settings-ui.spec.ts`, `settings-migration.spec.ts`.
  Full unit (exit 0) + 13 e2e zelené na 4174.

**→ Tím je celý VS Code-grade workspace (fáze 1–4) HOTOVÝ.** Orchestrace fází
3 i 4 přes paralelní/serializované subagenty s Codex (gpt-5.5) druhým názorem na
každý plán.

---

## 0a. Delta 2026-06-12 (večer) — VS Code-grade workspace, fáze 1

Směr schválen uživatelem: UI dotáhnout na úroveň VS Code **uvnitř DeckTermu**
(žádný embedovaný code-server — obcházel by foundation gates). Deštníkový design:
`docs/plans/2026-06-12-vscode-grade-workspace-design.md` (4 fáze), impl plán fáze 1:
`docs/plans/2026-06-12-workspace-windows.md`.

**Fáze 1 hotová (vše na `dev`, ověřeno Playwrightem na 4174):**

- **Surface windows** (`web/surface-windows.js`): Files/Git/Tasks/Editor jsou na
  desktopu (≥768px) přesouvatelná, resizovatelná okna se snapem (poloviny/kvadranty/
  maximalizace, Windows/VS Code styl) a z-orderem; mobil nechává fullscreen sheets.
  Files+Git mohou být otevřené současně (padla vzájemná exkluzivita right-surface).
- **Bottom dock**: akce „Dock" (overflow + palette) přepne terminálovou plochu do
  spodního VS Code-style panelu se sashem (15–75 %, dblclick reset); size-warning
  je v dock módu potlačen.
- **Settings KV**: `user_settings` tabulka (migrace 4) + `GET/PUT /api/settings`
  (actor-scoped, merge sémantika, null maže klíč) + `web/settings-store.js`
  (debounced batch PUT, localStorage fallback). Geometrie oken a dock stav se
  obnovují napříč zařízeními/prohlížeči.
- Testy: `foundation-settings.test.ts` (samostatný chain link v `test:unit`),
  `settings-store.test.js`, `surface-windows.test.js`, e2e `workspace-windows.spec.ts`;
  upraven `file-explorer-surface.spec.ts` (koexistence oken je teď záměr).

**Fáze 2–4 (plánované):** VS Code-grade git panel (strom změn, `@codemirror/merge`
diffy, push/pull/fetch/discard/stash za capability gatem) → explorer⇄git dekorace +
per-file timeline + editor gutter → settings UI (kategorie + search, migrace
localStorage klíčů).

---

## 0. Delta 2026-06-12 — noční QoL/direction session

Směrové rozhodnutí (uloženo i v agent memory): DeckTerm je **agent-aware dev cockpit**
pro jednoho vývojáře + pár důvěryhodných lidí — ne multi-tenant; kontejnerová izolace
max. pro task runs, až po UX. Plán noci: `docs/plans/2026-06-10-overnight-qol-and-direction.md`.

**Opravené bugy (zásadní):**

- **Sdílený tmux socket dev+prod** (`/tmp/deckterm/deckterm_deckterm.sock` — oba `.env`
  mají namespace `deckterm`) + `KillMode=control-group` ⇒ každý restart služby zabil tmux
  server i sessions druhé instance. Fix `2618203`: socket je `$DECKTERM_STATE_DIR/tmux/…`,
  dev unit má `KillMode=process` (tmux přežívá restart — ověřeno živě vč. obnovy scrollbacku).
  Prod dostal `KillMode=process` 2026-06-20. **2026-08-26 (fresh-install parity,
  `docs/plans/2026-08-26-fresh-install-parity.md`):** tyhle opravy žily jen v konfiguraci
  OVH boxu (ručně editované unity, drop-iny) — první čistá instalace (dedikace) je
  všechny znovu objevila. Teď jsou v produktu: shipnutá
  unita (dnes `deploy/systemd/deckterm.service`, user unit s `%h`) má `KillMode=process` + PATH,
  `deploy/needrestart/deckterm.conf`, `backend/service-lifecycle.ts` (startup `[lifecycle]`
  warning + Setup Doctor checky KillMode/needrestart/home root), terminál bez cwd startuje
  v prvním povoleném rootu, tlačítko „Finish setup" volá `POST /api/bootstrap`, doctor čte
  `EnvironmentFile=` běžící unity. **2026-08-30:** reaper defaulty 24 h/72 h z téhle
  dávky nahrazeny úplným vypnutím — session končí jen zavřením křížkem
  (`docs/plans/2026-08-30-session-lifetime-defaults-design.md`). Strop jen odkládá
  ztrátu: tichá session čekající na odpověď vypadá stejně jako opuštěná, ať je hranice
  2 h nebo 24 h. Zbytek téhle dávky (KillMode, needrestart, doctor checky) platí dál.
- **test:unit červený lokálně** — testy dědily env z DeckTerm service (legacy bypass,
  tunnel mode); fix `5fcd118` izoluje env ve foundation testech.
- **Reconnect klasifikace** běžela jen na 3. pokusu a neuměla ended-in-catalog ⇒ klient
  mlel 10/10 místo přesného overlay; fix `c24c306` (+ live countdown příštího pokusu).
- Mrtvý kód pryč: OpenCode proxy (-215 řádků v server.ts) a `gateway.py` (`90a736e`).

**Nové funkce:** scrollback search Ctrl+Shift+F (`6893240`) · palette módy `@` sessions /
`$` saved commands (`6ed2b4c`) · vysvětlitelné 403 (strukturované deny payloady +
`access-denied.js`, `ce92c5e`) · task badge v toolbaru + transition toasty (`9d801f8`) ·
kanban board v task panelu + default provider claude (`bff50f5`) · **in-browser editor
souborů** — CodeMirror 6, atomický save s mtime conflict guardem, audit (`572b261`).

**Bezpečnost/deploy:** `/api/health` vyjmut z CF Access JWT validace (deploy gate jede
přes loopback; `2c0011f`) a připraven kompletní runbook na přepnutí prodů
`cloudflare-tunnel → cloudflare-access` (per-user identity, aktivace gates) — provádí
Lukáš ručně dle runbooku.

Pozn.: scrollback replay po reconnectu (Hermes tip) **už existoval** (delta replay přes
`lastEventId` → `capture-pane -S -2000` fallback) — jen nebyl ověřený; teď je.

---

> **Účel:** Jeden dokument, ze kterého pochopíš, kde DeckTerm je, jak vznikal, jak se nasazuje na nový server, co je autoconfig, jak je navržen multisession a k čemu slouží tasky.
> **Pro koho:** pro tebe (orientace po delší době) i pro někoho nového, kdo by projekt přebíral.

Tohle je živý přehledový dokument. Detailní rozhodnutí a plány jsou v `docs/plans/`; tady je propojuju do celkového obrázku.

---

## 1. Co DeckTerm je (v jedné větě)

Browser-based terminálový workspace pro dlouhoběžící vzdálené dev session: perzistentní tmux shelly, plovoucí/dlaždicový window manager, mobile-first ovládání, file explorer + git panel omezený na povolené rooty, agent-aware status badge a supervizovaný task runner.

**Stack:** Bun runtime (kvůli `Bun.Terminal` PTY API) · Hono (routing/CORS) + nativní Bun WebSocket · vanilla JS + xterm.js frontend · `bun:sqlite` pro foundation state · tmux pro perzistenci. Jediné runtime dependency: `hono`, `@hono/cloudflare-access`, `oauth4webapi` (přihlášení firemním účtem) a `web-push` (push notifikace).

Klíčová vlastnost z hlediska rizika: **je to mocný nástroj na host-shell a filesystem.** Proto poslední ~3 měsíce vývoje nejsou nové terminálové fíčury, ale **bezpečnostní foundation**.

---

## 2. Časová osa vývoje

Vývoj má dvě jasně oddělené éry:

### Éra A — produktové UI fíčury (leden–duben 2026)

Většina commitů do ~dubna byla o použitelnosti terminálu a UI:

- terminal UI stabilita, scaling fix, clipboard overhaul, platform-adaptivní UI
- lazygit-style git panel + git API
- file explorer sidebar
- command palette + navigation layer, jump-layer MVP, recent workspaces
- shell action hierarchy + customizovatelné layouty toolbaru
- desktop tab wrap, toolbar overflow density, tab signal priority, merged workspace tab summary
- agent state badges (telemetry klasifikuje výstupní fázi agenta)
- foreground-running detekce

Tyhle věci dělají z DeckTermu příjemný terminál v prohlížeči. Plány k nim jsou v `docs/plans/2026-01-*` až `2026-04-*`.

### Éra B — bezpečnostní foundation (květen 2026 → teď)

V květnu proběhl review (`docs/plans/2026-05-12-deckterm-foundation-decisions.md`) s jedním zásadním rozhodnutím:

> **DeckTerm nepřepisovat. Posilovat funkční produkt malými, mergeable, bezpečnostně orientovanými řezy.**

Z toho vznikla série řezů **C0 → C1a → C1b → C2**, každý se ships _s testy_. Tohle je dominantní recent work a to, v čem ses začal ztrácet — rozepisuju to v sekci 3.

```
9462319  docs: capture DeckTerm foundation plan      ← rozhodnutí (C0/C1/C2 split)
4df04e3  feat: foundation bootstrap gate             ← C0
c85e992  feat: foundation capability grants          ← C0/C1 příprava
1ce7245  feat: C1a Multiuser Foundation + C1b design  ← C1a (actor/grants/sessions)
b1c8324  feat(tmux): opaque session names            ← C1b-01
4ffc893  feat(tmux): isolated tmux socket            ← C1b-02
1fda83b  feat(sessions): catalog reconnect flow      ← C1b-03
3768fe5  refactor: TerminalBackend interface         ← C1b-04
38b082c  feat: terminal.write mode + events log      ← C1b-05 & C1b-06
bb256e0  feat(ui): sessions drawer + mode indicators ← C1b-07
a908737  feat(cleanup): zombie reconciliation + reapers + OS isolation warnings ← C1b-08
ac208cd  feat(security): file/git/task gates + doctor hardening ← C2  (HEAD)
```

---

## 3. Bezpečnostní foundation — jak to dnes funguje

Princip: **strangler refactor.** Doménová logika postupně migruje z monolitického `server.ts` do `backend/services/foundation-*.ts`. Route handlery zůstávají tenké a volají služby.

### 3.1 Datový model (`backend/services/foundation-state.ts`)

`bun:sqlite` databáze v `$DECKTERM_STATE_DIR/deckterm.db` (default `$HOME/.deckterm`) s číslovanými migracemi. Tabulky:

| Tabulka             | Co drží                                                        | Řez    |
| ------------------- | -------------------------------------------------------------- | ------ |
| `users`             | uživatelské identity                                           | C0     |
| `project_roots`     | povolené rooty (import z `ALLOWED_FILE_ROOTS`)                 | C0     |
| `terminal_sessions` | vlastnictví + metadata terminálů (zdroj pravdy pro autorizaci) | C0/C1a |
| `audit_events`      | allow/deny rozhodnutí (actor, resource, action, reason, ts)    | C0     |
| `auth_identities`   | mapování Cloudflare Access `sub` → user                        | C1a    |
| `scoped_grants`     | konkrétní granty (capability + resource_type + resource_id)    | C1a    |
| `terminal_events`   | sekvenční log výstupu/control událostí pro recovery cursor     | C1b    |

Capabilities (granty): `terminal.create`, `terminal.attach`, `terminal.write`, `terminal.manage`, `root.use`.

**Gotcha:** `foundationStatePromise` je **module-level singleton** — jeden foundation state na proces. Proto API testy drží jeden foundation-bearing test na soubor (viz `task-api.test.ts`).

**Gotcha (state dir, 2026-06-01):** `DECKTERM_STATE_DIR` je rovněž module-level const zmražený při importu `server.ts`. Runtime služby v `createWebApp()` (task runner) proto resolvují state dir **za běhu** přes `resolveStateDir()` — jinak by test, který nastaví temp dir až po importu, psal task workspace do živého `~/.deckterm/tasks` (leakly `api-task-*` do reálného UI). Prod beze změny (env je při startu stabilní). `task-api.test.ts` má guard, že task přistál pod temp dir.

### 3.2 Bootstrap gate (C0)

Čerstvý/produkční start zablokuje host-terminal přístup, dokud neexistuje admin. Dvě cesty k prvnímu adminovi:

1. **Env-admin (preferováno pro prod):** když `CF_ACCESS_REQUIRED=1` a přijde validní Cloudflare Access identita shodující se s `DECKTERM_BOOTSTRAP_ADMIN_EMAIL`, vytvoří se první admin a bootstrap mód se spotřebuje.
2. **One-time token (self-hosted/local):** token v `$DECKTERM_STATE_DIR/bootstrap-token`, mód `0600`, single-use, TTL 1h.

Escape hatche (jen pro migraci/dev, tvrdě guardované proti produkci):

- `DECKTERM_LEGACY_NO_BOOTSTRAP=1` — obejde bootstrap (jen CI/test/dev; **migrace path, nezahazovat**). Hlučný warning při startu + doctor warning.
- `DECKTERM_DEV_INSECURE_LOCAL_ADMIN=1` — jen explicitní dev/local, ignoruje se v produkci / při CF Access / non-localhost bind.

### 3.3 Actor a granty (C1a)

- **Identita aktéra** se v produkci řeší **výhradně z Cloudflare Access** (`backend/services/foundation-actors.ts`): `sub` = stabilní subjekt, `email` = zobrazované jméno. Vlastní login/heslo je explicitně mimo scope.
- `backend/services/foundation-authorization.ts` — `canUseCapability()` / `authorizeTerminalSessionAccess()`, route capability registry, admin/wildcard sémantika.
- **Auth flow host-access endpointu:** vyřeš aktéra → namapuj path/resource na povolený root → vyžaduj capability grant → zapiš allow/deny audit row.

### 3.4 File/git/task gates (C2)

Sdílený `requireFileAccess()` gate v `server.ts` rozšiřuje stejnou actor/root/grant rezoluci na file API, git endpointy (přes `validateGitCwd`) a task create (`projectRoot`). Legacy path-only volání se neloguje spamem, ale zapisuje jako queryable audit-lite signál (`legacy_path_resolution`).

### 3.5 OS-level disclaimer (důležité!)

Multiuser permissions izolují přístup **na aplikační úrovni**. Všechny terminály a tmux session ale běží pod **stejným Unix uživatelem** (`deploy`). DeckTerm tedy **neposkytuje OS-level izolaci** procesů/souborů/secrets mezi uživateli. Pro tvrdou multi-tenant izolaci jsou potřeba kontejnery/VM/samostatní Unix uživatelé — to je plánováno (viz sekce 5), ale není hotové. Tenhle disclaimer je v `docs/operations-guide.md` a v onboarding/admin statusu. **Pozn. 2026-12-19:** oddělení uživatelů pod vlastními unixovými účty je mezitím postavené a vydané (sekce 0v a 0u), ale vypnuté, dokud ho správce serveru nezapne; bez něj platí tento odstavec dál.

---

## 4. Multisession — návrh a stav

Plný návrh: `docs/plans/2026-05-24-multisession-design.md`. Schváleno Lukášem 2026-05-24.

### 4.1 Závazná architektonická rozhodnutí

1. **tmux je implementační detail backendu.** Frontend ani autorizace nikdy neparsuje tmux session names. Identita terminálu žije v SQLite (`terminal_sessions`) přes opaque ID.
2. **tmux session names jsou opaque** — `deckterm_<instance>_<opaqueTerminalId>`, žádný email/owner/sub. (Dřív leakoval `ownerId` do `ps`/`tmux ls`.)
3. **izolovaný tmux socket** — `tmux -S $DECKTERM_STATE_DIR/tmux/<instance>.sock`, dir `0700`. Dev (4174) a prod (4173) instance se nekříží.
4. **bezpečnostní hranice je aplikační, ne OS-level** (viz 3.5).
5. **granulární autorizace** — `terminal.attach` = read-only monitoring, `terminal.write` = interaktivní vstup. Linked view není implicitně write.
6. **session recovery** — UI ukazuje active/detached session, explicitní reconnect, reconnect protokol s `lastEventId` cursorem.

### 4.2 Co je HOTOVO (C1b-01 až C1b-08, na `dev`)

- ✅ Opaque tmux session names + odstraněn owner parsing z recovery
- ✅ Izolovaný tmux socket wrapper
- ✅ `TerminalBackend` interface se dvěma impl: `raw-terminal-backend.ts` (přímý `Bun.Terminal`) a `tmux-terminal-backend.ts` (perzistence; `TMUX_BACKEND=1`, default v nasazení). tmux helpery vytaženy ze `server.ts`.
- ✅ Session catalog + reconnect flow
- ✅ `terminal.write` capability + WS `mode=read|write` (read-only attach blokuje input, audituje deny)
- ✅ `terminal_events` sekvenční log + `lastEventId` recovery cursor
- ✅ Sessions drawer v UI + mode indikátory (read-only / write / detached / reconnecting…)
- ✅ Zombie reconciliation, detached reapers (osiřelé session se zabíjejí po **8 h** neaktivity), OS isolation warnings

### 4.3 Cílový rozhodovací model (kdo smí co)

- Owner má implicitně `attach` + `write` + `manage` nad svým terminálem.
- Admin/global grant může mít wildcard.
- Non-owner s pouhým `terminal.attach` dostane **read-only** view; "take control" vyžaduje explicitní `terminal.write`.
- **Plán do budoucna:** každý aktér (dle své Cloudflare OTP identity) má vlastní dedikované session; cílem je plná kontejnerizace uživatelských profilů.

### 4.4 Persistence po reloadu

Po reloadu prohlížeče se automaticky obnovují session, které běžely předtím (frontend layout cache v `localStorage` přes `SessionRegistry`), backend to podpoří stabilní perzistencí v DB + plynulým reconnectem. Pravda o existenci a oprávnění session je **vždy server**, localStorage je jen layout cache.

### 4.5 Co ještě NENÍ (multisession backlog)

- `terminal_clients` tabulka byla v plánu jen jako volitelná — online clients se drží in-memory + audit connect/disconnect.
- Plný structured-event protokol "v2" pro všechny clienty (zatím se posílá i raw output kvůli kompatibilitě).
- Permission editor UI pro správu grantů.

---

## 5. Tasks — k čemu jsou

`backend/task-runner.ts` — **supervizovaný task runner.** Rozdíl proti "quick terminálu":

- **Quick terminal** = low-friction, otevřu shell a píšu. Zůstává.
- **Task** = strukturovaný workflow pro práci agenta/člověka s historií a výsledkem.

Co task dělá: rozjede pracovní workspace s **worker/judge terminály**, spouští **checks**, volitelně používá **git worktrees** pro izolaci. Provideři přes `DECKTERM_TASK_PROVIDERS` (`codex,claude`), max kol `DECKTERM_TASK_MAX_ROUNDS` (5). Task má registrovaný `projectRoot`, který od C2 prochází stejným file-access gate jako všechno ostatní.

> **Status sync & worktree deps (2026-05-31).** Když worker/judge terminál skončí, task se sám posune z `worker-running`/`judge-running` na `needs-user` (`taskRunner.handleTerminalExit`, napojeno přes module-level `onTerminalExit` registry v `closeAndRemoveTerminal`) — dřív visel navždy. A `createWorktree` symlinkuje `node_modules` z repo rootu do worktree, takže dep-importující checks (`bun run test:unit`) v izolovaném worktree nepadají na `Cannot find package`.

> **Follow-up úklid (2026-06-01).** Git panel: commit selhání teď surfacuje reálný důvod ("nothing to commit") — git ho píše na stdout, ne stderr, takže backend fallbackuje na stdout a `commit()` ho zobrazí inline (`#git-commit-status`) místo prázdného `alert()`; `git-error.js` zobecněn na `formatGitError`. Help: `?` už neotevírá help při psaní v inputu (`isEditableTarget`), `F1` funguje všude. Detaily a stav: `docs/plans/2026-05-29-followups-backlog.md` (#5/#7/#8).

> **Sessions drawer attach (2026-06-01).** Klik na řádek v Session Manageru uměl jen `switchTo` lokálně otevřené session; živá-ale-neotevřená session (tmux běží, ale tenhle prohlížeč ji nedrží) tiše nic. Nově čistá funkce `planSessionRowAction` (`web/session-actions.js`) rozhodne **focus / attach / open-here** z katalogu + lokální mapy a drawer renderuje status badge + kontextové akční tlačítko; attach jde přes existující `reconnectToTerminal`, open-here přes `createTerminal({cwd})`. Auto-reconnect i backend WS attach byly ověřeny jako funkční — drawer je manuální záchrana, když auto-reconnect vyčerpá pokusy. Design: `docs/plans/2026-06-01-sessions-drawer-attach-design.md`, backlog #9.

> **DB busy_timeout + dev/prod state izolace (2026-06-01).** Vytvoření terminálu občas padalo na 500 „Failed to create terminal" — `SQLITE_BUSY`: **dev (4174) i prod (4173) defaultně sdílely `~/.deckterm/deckterm.db`** a WAL DB neměla `busy_timeout`, takže souběžný zápis hned vyhodil výjimku. Fix: `openFoundationDb` nastavuje `PRAGMA busy_timeout = 5000` (souběžný zapisovatel počká); `createTerminal` surfacuje reálný backend důvod místo generické hlášky; **dev systemd unit dostal `DECKTERM_STATE_DIR=/home/deploy/.deckterm-dev`** → dev už nezapisuje do prod bezpečnostního stavu (prod zůstává `~/.deckterm`). ⚠️ **Pozn. pro budoucí session: dev foundation DB je teď `~/.deckterm-dev/deckterm.db`, ne `~/.deckterm`.** Backlog #10.

> **Follow-up k izolaci (2026-06-01).** Po splitu jela dev na fresh **nebootstrapnuté** DB → terminál se vytvořil, ale WS attach (`/ws/terminals/:id`) je gatovaný `isBootstrapComplete || isFoundationLegacyBypassEnabled`, takže vracel 403 „bootstrap required" → klient zacyklil na „Reconnecting…" (HTTP create projde, dead-check projde, ale socket se nikdy neotevře — „Expected 101"). Fix: dev unit dostal i `DECKTERM_LEGACY_NO_BOOTSTRAP=1` (ctí se jen s `DECKTERM_RUNTIME_ENV=development`, takže dev-only). **Dev unit teď drží: `DECKTERM_STATE_DIR=/home/deploy/.deckterm-dev` + `DECKTERM_LEGACY_NO_BOOTSTRAP=1` — při resetu dev DB nech obě.**

> **Reconnect klasifikace permanentního selhání (2026-06-01).** Aby se „Reconnecting… 10/10" na trvalém 403 už neopakovalo zbytečně: `ReconnectingWebSocket` na 3. pokus klasifikuje přes `web/reconnect-classify.js` (`classifyReconnectFailure` → `gone`/`blocked`/`retry`, probe `/api/terminals` + `/api/foundation/status`). `blocked` (401/403 katalog nebo terminál v katalogu + nebootstrapnutý server) → nový overlay `setup_required` (🔒 Open Setup / Retry / Close), smyčka se zastaví. Backlog #11, commit `50bc7cc`.

Záměr (z foundation rozhodnutí #18): **hybrid** — terminál pro rychlou práci, task pro strukturovanou agentní práci s auditovatelným outcome. Terminálové session můžou být buď připojené k tasku, nebo standalone.

> Pozn.: v C2 byla parkována změna defaultního providera `codex → claude` — je to _mimo_ bezpečnostní řez a čeká na samostatné rozhodnutí (model-research doporučuje držet codex jako delegátora). Default zatím zůstává `codex`.

**Co NENÍ:** native agent adaptéry (Claude/Codex/OpenCode/Hermes jako first-class) jsou zatím jen command-template profily. Plný redesign task/run/event-logu je odložený.

---

## 6. Nasazení na nový server — co jde z GitHubu a co ručně

Návod: `docs/install-dedicated-server.md`. Stručná pravda na otázku _"dotáhl by to někdo nový jen z GitHubu včetně CF?"_:

### Co jde "z GitHubu" (aplikace samotná)

```bash
curl -fsSL https://bun.sh/install | bash
sudo apt-get install -y git tmux curl
git clone https://github.com/ussi69-dotcom/deckterm.git /home/deploy/deckterm
cd /home/deploy/deckterm
bun install --frozen-lockfile
cp .env.example .env   # a vyplnit
# systemd user service (šablona je v install docu) → enable --now
```

Aplikace samotná se rozjede z gitu bez problému. Bootstrap gate tě donutí vytvořit prvního admina (token nebo CF env-admin).

### Co ručně (Cloudflare a okolí)

**Tohle z GitHubu samo nepřijede** — vyžaduje to konfiguraci v Cloudflare Zero Trust dashboardu:

1. Vytvořit self-hosted **Access application** pro `https://deckterm.example.com`.
2. Přidat email/domain/group policy.
3. Zkopírovat **application audience tag** do `CF_ACCESS_AUD`, team name do `CF_ACCESS_TEAM_NAME`.
4. Vytvořit **Cloudflare Tunnel** a nasměrovat hostname na `http://127.0.0.1:4174`.
5. `cloudflared` nainstalovat a spustit jako službu (config šablona: `deploy/cloudflared/config.example.yml`).

To je inherentně manuální/dashboard krok — nedá se commitnout do repa (jsou to účty, tokeny, DNS).

### Publish módy (`DECKTERM_PUBLISH_MODE`)

- `cloudflare-tunnel` — tunel; enforcement na CF edge, server-side JWT validace **vypnutá**.
- `cloudflare-access` — tunel + DeckTerm si **sám validuje** Cf-Access JWT (potřebuje `CF_ACCESS_TEAM_NAME` + `CF_ACCESS_AUD`).
- `nginx` / `local` / `direct` — jiné tvary nasazení.

### Závěr

**Aplikace ano, Cloudflare ne plně automaticky.** Z GitHubu rozjedeš server jednou sérií příkazů, ale Cloudflare Zero Trust (Access policy + Tunnel) je vždy ruční dashboard setup. Neexistuje (a ani nemůže existovat) jeden skript, co ti nakonfiguruje cizí CF účet.

---

## 7. Autoconfig — co existuje a co je v plánu

### Co UŽ existuje: Setup Doctor / Setup Wizard

`backend/onboarding-doctor.ts` je nejblíž "autoconfigu", co dnes máme. Není to plně automatický bootstrap, ale **asistovaná konfigurace**:

- **Health checks** — ověří state-dir + práva, DB writability, bootstrap-token práva, přítomnost binárek (`cloudflared`/`nginx`/`tmux`), bind adresu, CF Access nastavení, trusted origins.
- **Profilově orientovaná doporučení** — vybereš publish profil (`cloudflare-tunnel`, `cloudflare-access`, `nginx`, `local`, `direct`) a doctor vygeneruje:
  - `.env` updaty,
  - **systemd snippet**, **cloudflared snippet**, **nginx snippet**, **firewall snippet**,
  - manuální kroky, co musíš dodělat (např. CF dashboard).
- **Remediace** — `applyOnboardingRemediation()` (C2) umí aplikovat fix (např. zapsat `.env` updaty) a znovu spustit doctor. Endpointy:
  - `GET /api/onboarding/doctor?profile=cloudflare-tunnel`
  - `POST /api/onboarding/apply`
  - `POST /api/onboarding/remediate`
- Dostupné i z prohlížeče: **More → Setup → Run Doctor**, plus CLI `bash scripts/doctor.sh .env`.

Takže: **doctor ti vygeneruje konfiguráky a ukáže, co dodělat ručně. Negeneruje Cloudflare účet ani sám nespustí systemd.**

### Co je v plánu (a co ne)

Z foundation rozhodnutí (#27 config hierarchy): `defaults < config file < env vars < CLI flags + config doctor`, plus "effective config printing s redakcí" — částečně se rozvíjí přes doctor. Plný "one-command bootstrap" pro nový server tehdy nebyl naplánovaný. **Pozn. 2026-12-19:** od prosince 2026 existuje instalátor `scripts/install.sh`, který DeckTerm nainstaluje jedním příkazem, i s průvodcem `--guide` (sekce 0v a 0u); ruční kroky v Cloudflare ze sekce 6 zůstávají.

---

## 8. CI/CD a prostředí

Detail: `docs/operations-guide.md`.

### Prostředí

|        | Dev                         | Prod                                                      |
| ------ | --------------------------- | --------------------------------------------------------- |
| Cesta  | `/home/deploy/deckterm_dev` | release symlink `/home/deploy/apps/deckterm/prod/current` |
| Branch | `dev`                       | `main`                                                    |
| Port   | **4174**                    | **4173**                                                  |
| Služba | `deckterm-dev.service`      | `deckterm.service`                                        |

**Všechny testy běží proti 4174, nikdy proti prod 4173.** Prod už neběží z live checkoutu — `main` se deployuje přes GitHub Actions.

### Git flow

`feature/*` → `dev` (validace na 4174) → `main` (produkce, atomický rollout).

### Workflows

- **`ci.yml`** — joby `unit`, `smoke-e2e`, `isolation-e2e` (dva skutečné účty), `fresh-install`, `fresh-install-signin`, `fresh-install-restore`, `fresh-install-guide` a `fresh-install-isolation` (čistý stroj; poslední projde firemní instalaci s oddělením uživatelů, upgrade a návrat) na push/PR.
- **`deploy-main.yml`** — verify-and-package (testy + smoke E2E + tarball) → deploy přes SSH (gated `ENABLE_PROD_DEPLOY=1`): release dir, symlink env, install, candidate na `PROD_CANDIDATE_PORT`, health check, repoint `current`, restart služby, verify, **rollback na `previous` při selhání**.
- **`promote-dev-to-main.yml`** — vytvoří/aktualizuje promotion PR `dev → main`.
- **`release.yml`** — na značku `v<verze>`: testy, balíček verze, kontrolní součty, podpis původu a vydání na GitHubu. Nic nenasazuje.

Po "push to main" vždy ověř, že workflow **Deploy Main** prošel, než prohlásíš prod za aktualizovaný. Prod ručně nedeployovat, pokud to není explicitně vyžádané.

### Testy

- `bun run test:unit` — kanonický correctness gate. Nový `*.test.ts/js` **musí** být přidán do `test:unit` v `package.json`, jinak ho CI přeskočí.
- `bun x tsc --noEmit` je zelený a je to tvrdý gate v CI (od 2. 7. 2026); `bun run typecheck:scripts` stejně přísně kontroluje `scripts/`.
- E2E: `bun run test:e2e:smoke` / `test:e2e` / `test:all`.

---

## 9. Roadmapa / co dál (backlog)

Explicitně **odloženo** (z foundation rozhodnutí — nestaví se teď):

- Permission editor UI (správa grantů z UI)
- Secrets manager (později: 1Password/Vault/Doppler/SOPS adaptéry)
- Native agent adaptéry (zatím command-template profily)
- Plný task/run/event-log redesign
- Artifacts auto-collection
- **Docker/kontejnerová izolace** uživatelských profilů (cílový stav pro tvrdou multi-tenant izolaci)
- Transcript policy UI (modes `none`/`commands`/`full`)
- Postgres/S3 storage (dnes SQLite + filesystem)
- Stabilní veřejné REST API garance

Nejbližší logické pokračování po C2: dotáhnout multisession backlog (sekce 4.5), případně začít permission editor UI nebo kontejnerizaci podle priority.

---

## 10. Mapa klíčových souborů a dokumentů

**Kód:**

- `backend/server.ts` — ~21k řádků, celý HTTP/WS povrch. Seamy: `createWebApp()`, `startWebServer()`, `reconcileSessionsOnStartup()`.
- `backend/services/foundation-state.ts` — DB, migrace, granty, sessions, audit.
- `backend/services/foundation-authorization.ts` — autorizační rozhodnutí, route registry.
- `backend/services/foundation-actors.ts` — Cloudflare Access → aktér.
- `backend/services/{raw,tmux}-terminal-backend.ts` — `TerminalBackend` impl.
- `backend/task-runner.ts` — supervizovaný task runner.
- `backend/onboarding-doctor.ts` — setup wizard / autoconfig asistent.
- `backend/telemetry.ts` — agent badge klasifikace.
- `web/app.js` — ~21k řádků frontendu (TileManager, TerminalManager, ReconnectingWebSocket, SessionRegistry).

**Dokumenty:**

- `docs/plans/2026-05-12-deckterm-foundation-decisions.md` — **kořenová rozhodnutí** (C0/C1/C2 split, grant model, 35 decision-log bodů).
- `docs/plans/2026-05-13-c1a-multiuser-foundation.md` — C1a plán.
- `docs/plans/2026-05-24-multisession-design.md` — **kompletní multisession návrh** (C1b).
- `docs/plans/2026-05-29-c2-file-git-task-gates.md` — C2 plán.
- `docs/install-dedicated-server.md` — instalace na nový server.
- `docs/operations-guide.md` — prostředí, CI/CD, deploy/rollback, security model.
- `docs/product-guide.md` — produktový pohled.
- `docs/plans/2026-05-12-comparable-projects-research.md` — srovnání s konkurencí.
