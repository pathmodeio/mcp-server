/**
 * The Finnish half of the readiness gate's vocabulary.
 *
 * The gate reads text against fixed word lists, and until 2026-09-27 those lists were English
 * only. A Finnish intent written from a Finnish source (the AI language contract keeps synthesized
 * prose in the source language) then failed the objective and outcomes checks on wording alone:
 * found preparing a demo for a Finnish client, where the English spec passed and its translation
 * did not.
 *
 * The rule these lists follow: every Finnish term translates a term the English list already
 * has, so a Finnish sentence is graded as strictly as its English translation, no more and no
 * less. The floors come with the words: vagueness markers and subjective terms are translated too,
 * so a Finnish platitude still fails. Idiom is followed where word-for-word would miss it
 * ("struggle to" is usually "on vaikea", "can't find" is "ei löydä").
 *
 * Why these are separate patterns rather than alternatives in the English ones: `\b` is
 * ASCII-only in JavaScript, so it sees a word boundary inside "käyttäjä" at every ä. Here a
 * boundary is any non-letter, å, ä and ö included. Finnish also builds compounds ("kehitystiimi",
 * "tietoturvariski"), so stems that name an actor, a problem or a quantity may end a compound and
 * match anywhere in a word; short or ambiguous stems must begin one, and particles must be whole
 * words.
 *
 * English is untouched. No entry is also an English word or the start of one ("vain", only, is a
 * constraint marker in Finnish and a word in English, so it counts only before a number; stems
 * like "nosta" are spelled out so they cannot begin "nostalgia"). The gates OR these in beside the
 * English patterns, and lib/intentReadiness.test.ts fails if any of them matches an item of the
 * English corpus or one of the English words that once collided.
 *
 * Both readiness gates import this one module (lib/intentReadiness.ts and
 * packages/mcp-server/src/readiness.ts), so the vocabulary cannot drift between the web app, the
 * MCP server and the CLI. Labeled Finnish items in scripts/fixtures-readiness-benchmark.json
 * (tag `fi`) calibrate it.
 */

const LETTER = 'a-zåäö';

/** May match anywhere in a word: distinctive stems that also end compounds. */
const anywhere = (stems: string[]) => `(?:${stems.join('|')})`;
/** Must begin a word. */
const atWordStart = (stems: string[]) => `(?:^|[^${LETTER}])(?:${stems.join('|')})`;
/** Must begin and end a word (particles, numerals, fixed phrases). */
const wholeWords = (words: string[]) => `(?:^|[^${LETTER}])(?:${words.join('|')})(?![${LETTER}])`;
const pattern = (...parts: string[]) => new RegExp(parts.join('|'), 'i');

const NUMBER_WORDS = 'nolla|yksi|yhden|kaksi|kahden|kolme|kolmen|neljä|neljän|viisi|viiden|kuusi|kuuden|seitsemän|kahdeksan|yhdeksän|kymmenen';

/**
 * An amount: a number word with a unit after it ("kolme päivää", "viidessä minuutissa"). Units are
 * whole words, because "päivi" and "tunni" also begin "päivitys" (update) and "tunniste" (identifier).
 */
const AMOUNT = `(?:^|[^${LETTER}])` +
    '(?:kaksi|kahden|kahdessa|kahta|kolme|kolmen|kolmessa|kolmea|neljä|neljän|neljässä|neljää|viisi|viiden|viidessä|viittä'
    + '|kuusi|kuuden|kuudessa|kuutta|seitsemän|seitsemässä|kahdeksan|kahdeksassa|yhdeksän|yhdeksässä|kymmenen|kymmenessä)'
    + '(?:toista|kymmentä|kymmenen|kymmenessä)?\\s+'
    + '(?:(?:sekuntia|sekunnin|sekunnissa|minuuttia|minuutin|minuutissa|tuntia|tunnin|tunnissa|(?:arki|työ)?päivä(?:ä|n|ssä)'
    + '|vuorokautta|vuorokauden|vuorokaudessa|viikkoa|viikon|viikossa|kuukautta|kuukauden|kuukaudessa|vuotta|vuoden|vuodessa)'
    + `(?![${LETTER}])(?!\\s+sitten(?![${LETTER}]))|(?:klikkausta|klikkauksen|klikkauksella|yritystä|yrityksen)(?![${LETTER}])`
    + `|kertaa(?![${LETTER}])(?!\\s+paremp))`;

// ── Objective ───────────────────────────────────────────────────────────────

/**
 * "Give / let / help / enable someone": the verb with its recipient in the allative ("anna
 * kuraattoreille", give curators). It names an actor and a capability at once, the Finnish form of
 * ACTOR_STRUCT_RE's "enable <X>". The verbs alone are not vocabulary: "anna" is also the name
 * Anna, and "anta" begins "Antarctica".
 */
const GIVE_TO = `(?:^|[^${LETTER}])(?:mahdollist|salli|anna|anta|auta|autta|tue|tuke)[${LETTER}]*\\s+[${LETTER}]+(?:lle|ille)(?![${LETTER}])`;

/** Translates ACTOR_RE, plus the case-insensitive half of ACTOR_STRUCT_RE (GIVE_TO). */
export const FI_ACTOR_RE = pattern(
    anywhere([
        'käyttäj', 'asiaka', 'asiakk', 'tilaaj', 'tiimi', 'tiime', 'kehittäj', 'ylläpitäj',
        'hallinnoij', 'vierailij', 'kävijä', 'kävijö', 'ostaj', 'myyj', 'operaattor', 'esihenkil',
        'esimie', 'päällik', 'johtaj', 'potila', 'agentt', 'agentei', 'perustaj', 'omistaj',
        'vetäj', 'jäsen(?!n)', 'työntekij', 'hakij', 'ehdok', 'pelaaj', 'tuottaj', 'kuraattor',
        'opiskelij', 'oppilas', 'oppilaa', 'oppilai', 'opettaj', 'asioij', 'kauppia', 'arvioij', 'tarkastaj', 'insinöör',
        'suunnittelij', 'analyytik', 'markkinoij', 'rekrytoij', 'sidosryhm', 'ihmis', 'henkilöst', 'henkilökun',
    ]),
    wholeWords(['agentin', 'agentit', 'vanhemmat', 'vanhempien', 'vanhemmille', 'vanhemmilla', 'vanhemmilta']),
    GIVE_TO,
);

/**
 * Translates the named-subject half of ACTOR_STRUCT_RE, and is case-sensitive like it: a
 * capitalized name followed by a verb ("Jake ei pysty", Jake can't).
 */
export const FI_ACTOR_STRUCT_RE = new RegExp(
    `(?:^|[^${LETTER}A-ZÅÄÖ])[A-ZÅÄÖ][${LETTER}]{2,}\\s+(?:ei|eivät|voi|voivat|pystyy|pitäisi|tarvitsee|haluaa|haluavat|epäonnistuu|menettää|kamppailee)(?![${LETTER}])`,
);

/** Translates PROBLEM_RE: the concrete failure an objective names. */
export const FI_PROBLEM_RE = pattern(
    // can't, cannot, unable: a negation verb before the modal or the verb it negates
    `(?:^|[^${LETTER}])(?:ei|en|et|emme|ette|eivät)\\s+(?:voi|pysty|kykene|löydä|näe|onnistu|ehdi|saa|pääse|toimi)(?![${LETTER}])`,
    anywhere([
        'mahdot', 'kamppail', 'vaike', 'hankal', 'epäonnistu', 'kaatu', 'virhe', 'keskeyt',
        'hylkä', 'luopu', 'puuttu', 'puutte', 'huomaamat', 'unohtu', 'menettä', 'menete', 'katoa',
        'kadot', 'kadonn', 'rikki', 'rikko', 'hajoa', 'hämmen', 'sekaan', 'sekav', 'epäsel', 'viive',
        'viiväst', 'myöhäst', 'pullonkaul', 'vanhentu', 'kitka', 'tuskalli', 'työlä', 'manuaali',
        'hukka', 'tuhla', 'vaara',
        // risk, in any case form, but never inside "riskiness" or "brisket"
        `riski(?:n|t|ä|en|lle|ssä|stä|ksi)?(?![${LETTER}])`, 'riskej', 'riskeih', 'riskeis', 'riskeil',
    ]),
    atWordStart([
        'estä', 'esty', 'käsin', 'hidas', 'hitaa', 'jumissa', 'jumittu', 'jumiin', 'juuttu', 'turha',
        'putoa', 'pudo', 'hävi',
    ]),
    wholeWords(['kesken']),
);

/** Translates CAPABILITY_RE: what an objective enables, or the change it makes. */
export const FI_CAPABILITY_RE = pattern(
    GIVE_TO,
    // Verb forms are spelled out where a bare stem would begin an English word: "nosta"
    // (nostalgia), "paran" (paranoid), "automa" (automatic), "massa" (massage), "salli" (Sallie).
    atWordStart([
        'mahdollist', 'mahdollisuu', 'sallii', 'sallia', 'sallit', 'sallim', 'autta', 'tarjoaa',
        'tarjota', 'tarjoav', 'tarjoam', 'tukee', 'tukea', 'tukev', 'tukem', 'nostaa', 'nostav',
        'nostam', 'nostetaan', 'nostettu', 'vähen', 'leikka', 'leikat', 'pienen', 'lyhen', 'puolit',
        'poist', 'kasvatt', 'lisät', 'parantaa', 'parantav', 'parantam', 'parantu', 'parann',
        'sujuvoit', 'virtaviivaist', 'automaat', 'automatisoi', 'nopeut', 'kiihdyt', 'varmist',
        'toimit', 'suorit', 'valmistu', 'täydent', 'tyhjent', 'selvit', 'ylläpit', 'säilytt',
        'saavut', 'yksinkertaist', 'yhdist', 'koonti', 'kokoa', 'seurat', 'seurant', 'seuraa(?!v)',
        'mitta', 'mitat', 'näke', 'nähd', 'näky', 'katsel', 'katso', 'tarkast', 'pääs', 'löy',
        'ymmär', 'tietä', 'tiedä', 'esikatsel', 'ajoit', 'aikataulut', 'jatka', 'tutki', 'järjestä',
        'järjesty', 'julkai', 'täsmäy', 'massamuok', 'massatoim', 'pysty', 'kyken', 'reagoi',
    ]),
    // "auta" (help) takes a partitive object ("auta tiimiä"), so it is vocabulary on its own too;
    // only whole, because "auta" begins "autarky".
    wholeWords(['auta', 'takaa', 'taata', 'takaavat', 'loppuun', 'avaa', 'avata', 'avaavat', 'esiin', 'esille']),
);

/** Translates VAGUE_MARKER_RE: buzzwords that turn an objective into a platitude. */
export const FI_VAGUE_MARKER_RE = pattern(
    anywhere([
        'luokkansa paras', 'alansa paras', 'maailmanluok', 'saumato', 'saumatt', 'huippumoder',
        'huipputekn', 'huippuluok', 'ilahdu', 'ilahdutt', 'intuitiivi', 'kokonaisvaltai', 'mullist',
        'sukupolven', 'kitkato', 'kitkatt', 'pelinmuutt', 'tyytyväi', 'sujuvamp', 'sujuvamm',
        'maagi', 'taianomai', 'uskomato', 'mahtav',
    ]),
    atWordStart(['vanka', 'iloi', 'iloise', 'onnelli', 'upea', 'huike', 'tehdä enemmän', 'tekemään enemmän']),
    wholeWords(['vau', 'wau']),
);

// ── Outcomes ────────────────────────────────────────────────────────────────

/**
 * Translates the observable half of isOutcomeMeasurable in one pattern: spelled-out counts in a
 * count context or with a unit, metric words, "X can / sees / gets", and state assertions. Refusals are the
 * exception and have their own pair below. A literal digit is already accepted in any language by
 * OUTCOME_NUMERIC_RE.
 */
export const FI_OUTCOME_MEASURABLE_RE = pattern(
    // exactly / only / at most / all N; a stated target; bare zero (never "nollakonfiguraatio")
    `(?:^|[^${LETTER}])(?:täsmälleen|tasan|vain|ainoastaan|enintään|korkeintaan|kaikki)\\s+(?:${NUMBER_WORDS})(?![${LETTER}-])`,
    `(?:^|[^${LETTER}])tavoite\\s*(?::|=|\\s+on)\\s*(?:täsmälleen\\s+|tasan\\s+)?(?:${NUMBER_WORDS}|ei yhtään)(?![${LETTER}-])`,
    `(?:^|[^${LETTER}])nolla(?:an)?(?![${LETTER}-])`,
    AMOUNT,
    // under, over, at least, at most, within, fewer/less/more than, per
    wholeWords([
        'alle', 'yli', 'vähintään', 'ainakin', 'enintään', 'korkeintaan', 'sisällä', 'kuluessa',
        'vähemmän kuin', 'harvemmin kuin', 'enemmän kuin', 'kohden',
    ]),
    // reach, drop, rise, grow, decrease, eliminate; rate, share, conversion, retention, adoption,
    // score, benchmark, baseline
    atWordStart([
        'saavut', 'putoa', 'pudo', 'vähene', 'vähent', 'pienene', 'pienent', 'kasva', 'nouse',
        'puolittu', 'poistuu',
    ]),
    anywhere([
        'prosent', 'osuus', 'osuude', 'konversi', 'pysyvyy', 'käyttöönot', 'käyttöast', 'pistemäär',
        'vertailuarvo', 'lähtötaso',
    ]),
    // X can / is able to / sees / gets / receives, and "X can't" as in English. The subject is never
    // the negation itself: "Ei saa hidastaa" is a prohibition (must not slow down), not "X gets".
    `(?:^|[^${LETTER}])(?!(?:ei|en|et|emme|ette|eivät)(?![${LETTER}]))[${LETTER}]+\\s+(?:(?:ei|eivät)\\s+)?(?:voi|voivat|pystyy|pystyvät|kykenee|kykenevät|näkee|näkevät|saa|saavat|vastaanottaa|vastaanottavat)(?![${LETTER}])`,
    // no longer, without X, fully, displayed, visible, notified, confirmed, enabled, disabled,
    // redirected, automated, documented, exists, persists, never, always, produces no, with no
    `(?:^|[^${LETTER}])(?:ei|eivät)\\s+(?:enää|synny|tuota|yhtään|ainuttakaan)(?![${LETTER}])`,
    `(?:^|[^${LETTER}])ilman\\s+[${LETTER}]`,
    // contains only / exactly the filtered, selected or matching set ("shown" is covered by näytet and
    // näky below). Finnish has no "the", so the bare participle stands for the definite set.
    `(?:^|[^${LETTER}])sisältä(?:ä|vät)\\s+(?:vain|ainoastaan|täsmälleen|tasan)\\s+(?:(?:tällä hetkellä|parhaillaan)\\s+)?(?:suodatet(?:ut|un|tu)|valit(?:ut|un|tu)|vastaava(?:t|n)?)(?![${LETTER}])`,
    wholeWords(['täysin', 'olemassa', 'koskaan', 'aina', 'käytössä', 'käyttöön', 'käytöstä', 'pysyy', 'pysyvät']),
    atWordStart([
        'näyttä', 'näytet', 'näky', 'ilmoitet', 'ilmoitu', 'vahvistet', 'vahvistu', 'ohjataan',
        'ohjautu', 'automaat', 'automatisoi', 'dokumentoi', 'säily',
    ]),
);

/**
 * Translates OUTCOME_REFUSAL_RE: the system prevents, blocks, rejects or refuses something.
 * "Estetään" (is prevented, is blocked) matches in any form, as "blocked" and "prevented" do;
 * "hylätään" (is rejected) and "kieltäytyy" (refuses) only as the verb, as "is refused" and
 * "rejects" do. The gates count a refusal only beside FI_OUTCOME_REFUSAL_CASE_RE.
 *
 * "Hylätä" also means to abandon, so "käyttäjät hylkäävät ostoskorin" (users abandon the cart)
 * reads as a refusal where its English translation does not. That is the one place this list is
 * looser than English. It still needs a qualifier from FI_OUTCOME_REFUSAL_CASE_RE, and an outcome
 * about cart abandonment nearly always carries a number, which passes in both languages anyway.
 */
export const FI_OUTCOME_REFUSAL_RE = pattern(
    atWordStart(['estet', 'esty']),
    wholeWords(['hylätään', 'hylättiin', 'hylkää', 'hylkäävät', 'kieltäytyy', 'kieltäytyvät']),
    `(?:^|[^${LETTER}])(?:on|ovat|oli|olivat|tulee|tulevat)\\s+hylät(?:ty|yt|yksi)(?![${LETTER}])`,
);

/**
 * Translates OUTCOME_REFUSAL_CASE_RE: which case is refused, or what the refusal names. Relative
 * pronouns carry "that / which / who / whose / where", conjunctions carry "when / if / while /
 * until / unless / before / after / than", and verbs carry "names / lists / quotes / cites /
 * identifies / points to".
 *
 * English "with", "from" and "for" are usually case endings in Finnish, and no word list reads a
 * case ending: "toiselle työtilalle myönnetty tunniste hylätään" (a token issued for another
 * workspace is rejected) fails here while its English translation passes. That is the one place
 * this list is stricter than English. Written with a relative clause ("tunniste, joka on myönnetty
 * toiselle työtilalle, hylätään") it passes. Only the postpositions translate ("kanssa", with;
 * "varten", for; "peräisin", from).
 */
export const FI_OUTCOME_REFUSAL_CASE_RE = pattern(
    // joka, jotka, jonka, joiden, jota, joita, jossa, joissa, josta, joista, johon, joihin, jolla,
    // joilla, jolle, joille, jolta, joilta, joksi, joiksi, jolloin
    `(?:^|[^${LETTER}])jo(?:ka|tka|nka|iden|ta|ita|ssa|issa|sta|ista|hon|ihin|lla|illa|lle|ille|lta|ilta|ksi|iksi|lloin)(?![${LETTER}])`,
    wholeWords(['kun', 'jos', 'ellei', 'elleivät', 'kunnes', 'ennen', 'jälkeen', 'kuin', 'kanssa', 'varten', 'peräisin', 'vailla']),
    atWordStart([
        'ulkopuol', 'puuttu', 'sisältä', 'nimeä', 'nimetään', 'listaa', 'listaav', 'listataan',
        'luettel', 'siteeraa', 'mainitse', 'yksilöi', 'tunnista', 'osoitta', 'viittaa',
    ]),
);

/** Translates OUTCOME_SUBJECTIVE_RE: a claim no one can check, whatever number is attached. */
export const FI_OUTCOME_SUBJECTIVE_RE = pattern(
    anywhere([
        'luokkansa paras', 'alansa paras', 'maailmanluok', 'saumato', 'saumatt', 'ilahdu',
        'ilahdutt', 'intuitiivi', 'tyytyväi', 'laatu', 'laadu', 'laadukk', 'rakasta',
        'maagi', 'taianomai', 'uskomato', 'mahtav', 'mukaansatempaa', 'koukuttav',
        'merkityksellis', 'hiottu',
    ]),
    atWordStart(['iloi', 'iloise', 'onnelli', 'upea', 'huike']),
    wholeWords(['vau', 'wau']),
);

// ── Constraints ─────────────────────────────────────────────────────────────

/** Translates CONSTRAINT_MARKER_RE: a prohibition, bound or obligation an implementation can break. */
export const FI_CONSTRAINT_MARKER_RE = pattern(
    wholeWords([
        'ei', 'eivät', 'älä', 'älkää', 'ilman', 'ainoastaan', 'aina', 'koskaan', 'enintään',
        'vähintään', 'korkeintaan', 'alle', 'yli', 'sisällä', 'pitää', 'täytyy', 'oltava',
        'vaatii', 'vaativat', 'vaaditaan', 'vaadittu', 'vaadittava',
    ]),
    atWordStart([
        'kiell', 'vältt', 'vältet', 'rajoit', 'maksim', 'kiintiö', 'budjet', 'kunnioit', 'noudat',
        'mukai', 'säilyt', 'säily', 'pysy', 'ylläpit', 'taaksepäin yhteensopiv',
    ]),
);

// ── Title ───────────────────────────────────────────────────────────────────

/**
 * Translates GENERIC_TITLE_WORDS: words that carry no identity on their own, so a title made only
 * of these ("Uusi ominaisuus", "Sekalaiset korjaukset") is a label, not a name. Lowercase, compared
 * after the title word is stripped to letters, digits and hyphens. "asia" is left out on purpose:
 * it is also an English word (Asia), and a Finnish entry must never change an English title.
 */
export const FI_GENERIC_TITLE_WORDS: ReadonlySet<string> = new Set([
    'uusi', 'uudet', 'uusia', 'uuden', 'uutta', 'minun', 'meidän', 'oma', 'omat', 'tämä', 'tuo',
    'jokin', 'jotain', 'joitain', 'lisää', 'parempi', 'paremmat', 'parempia', 'intentti',
    'intentit', 'intentio', 'intentiot', 'aikomus', 'ominaisuus', 'ominaisuudet', 'ominaisuuksia',
    'ideat', 'ideoita', 'määrittely', 'määrittelyt', 'speksi', 'speksit', 'luonnos', 'luonnokset',
    'testi', 'testit', 'testaus', 'juttu', 'jutut', 'juttuja', 'asiat', 'asioita', 'nimetön',
    'paikkamerkki', 'sekalaiset', 'sekalaista', 'sekalaisia', 'muut', 'muuta', 'yleinen', 'yleiset',
    'erilaiset', 'erilaisia', 'useita', 'päivitys', 'päivitykset', 'päivityksiä', 'parannus',
    'parannukset', 'parannuksia', 'paranna', 'parantaa', 'korjaus', 'korjaukset', 'korjauksia',
    'korjaa', 'muutos', 'muutokset', 'muutoksia', 'työ', 'työt', 'töitä', 'kohta', 'kohdat',
    'kohtia', 'tehtävä', 'tehtävät', 'tehtäviä',
]);
