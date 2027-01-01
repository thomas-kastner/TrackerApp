# TrackerApp auf eigenem Server – Installation und Betrieb

## Aufbau

```
Browser ──HTTPS──> Caddy ──> app (Node.js, Port 3000) ──> PostgreSQL (Datenbank "trackerapp")
                     └─────> Keycloak (/kc)  ─────────────> PostgreSQL (Datenbank "keycloak")
```

| Dienst | Aufgabe |
|---|---|
| `caddy` | Reverse Proxy, holt und erneuert das HTTPS-Zertifikat selbst, sperrt die Keycloak-Administration nach außen |
| `app` | Liefert die Seite aus, REST-API, Live-Updates, Dateiablage, Erinnerungs-Mails |
| `keycloak` | Anmeldung mit Benutzer/Passwort, optional MFA per Authenticator-App (TOTP), Passwort vergessen |
| `db` | PostgreSQL 17 mit zwei Datenbanken: `trackerapp` und `keycloak` |
| `backup` | Täglicher Dump beider Datenbanken plus Archiv der Anhänge nach `./backups` |
| `updater` | Aktualisiert Keycloak, wenn ein Admin es in der TrackerApp auslöst; ohne Netzwerk |
| `clamav` (optional) | Virenscan aller Uploads |
| `uptime-kuma` (optional) | Erreichbarkeits-Monitor |

Die Seite ist dieselbe `trackerapp.html` wie in claude.ai. Auf dem Server schaltet sie automatisch in den Server-Modus.

## Voraussetzungen

- Linux-VM (Ubuntu 24.04 LTS oder Debian 12), 2 vCPU, 4 GB RAM, 20 GB Platte (mit ClamAV: 6 GB RAM)
- Docker Engine mit Compose-Plugin
- DNS-Eintrag, z. B. `tracker.example.com`, der auf die VM zeigt; Ports 80 und 443 offen
- Optional: SMTP-Zugang für „Passwort vergessen“ und Erinnerungen

## Installation

```sh
git clone https://github.com/thomas-kastner/TrackerApp.git && cd TrackerApp
cp .env.example .env
# .env ausfüllen: SITE_ADDRESS, PUBLIC_URL und alle Passwörter (z. B. je: openssl rand -hex 24)
# BOOTSTRAP_ADMIN = Keycloak-Benutzername der ersten Admin-Person
docker compose up -d --build
docker compose ps        # alle Dienste "healthy"
```

Der erste Start dauert 1–2 Minuten: Keycloak legt das Realm `trackerapp` an, die App ihre Tabellen.

## Benutzer anlegen

1. TrackerApp → Einstellungen → **Benutzer** → **Neuer Benutzer** (nur Admins). Benutzername, E-Mail, Vor- und Nachname und ein **Startpasswort** sind Pflicht; vorher lässt sich nicht speichern. Auf Wunsch wird die Authenticator-App (MFA) gleich verlangt.
2. Startpasswort der Person mitteilen. Bei der ersten Anmeldung vergibt sie ein eigenes Passwort und bekommt eine Mail zum **Bestätigen der Adresse** (Link 60 Minuten gültig). Ohne Bestätigung ist keine Anmeldung möglich.
3. Danach erscheint sie im Bereich **Benutzer** der Startseite. Rollen vergeben Admins dort: **Admin**, **Mitglied**, **Nur lesen**. Neue Personen bekommen `DEFAULT_ROLE` (Standard: Mitglied). Die Person aus `BOOTSTRAP_ADMIN` wird bei ihrer ersten Anmeldung Admin.
4. **Bearbeiten** ändert Name, E-Mail und Passwort. Eine geänderte Adresse muss neu bestätigt werden; dabei und bei einem neuen Startpasswort wird die Person überall abgemeldet.
5. **Entfernen** im Bereich Benutzer sperrt den Zugang sofort (laufende Sitzungen enden). Das Konto in Keycloak bleibt bestehen und kann dort zusätzlich deaktiviert werden.

**Erstes Konto einer neuen Installation:** Keycloak-Administration unter `https://<host>/kc/admin/` öffnen (nur aus den Netzen in `ADMIN_ALLOW`, Standard: private Netze; sonst per SSH-Tunnel), Anmeldung mit `KEYCLOAK_ADMIN` / `KEYCLOAK_ADMIN_PASSWORD`, Realm **trackerapp** → **Users** → **Add user**: Benutzername wie `BOOTSTRAP_ADMIN`, „Email verified“ einschalten (es gibt noch keinen Mailserver), dann **Credentials** → Passwort setzen. In der Keycloak-Oberfläche selbst gelten Pflicht-Passwort und erneute Bestätigung nach einer Adressänderung nicht; dort „Email verified“ bei einer Änderung von Hand ausschalten.

Selbstregistrierung ist aus. Passwortregel: mindestens 12 Zeichen, nicht der Benutzername oder die E-Mail, keine der letzten 3. Nach 5 Fehlversuchen wird das Konto zeitweise gesperrt.

### Mails von Keycloak

Bestätigungsmails und „Passwort vergessen“ gibt Keycloak im Docker-Netz an die TrackerApp weiter (`app:2525`, nicht nach außen erreichbar, mit Anmeldung). Sie gehen über den Mailserver aus Einstellungen → **Mail** hinaus, auch mit OAuth2 (Outlook.com). Fehler stehen in `docker compose logs app` („sign-in mail failed“).

**Bestehende Installation** nach dem Update einmal einrichten (neue Installationen haben alles aus dem Realm-Import):

```sh
docker compose up -d --build
docker compose exec keycloak /bin/bash /setup.sh
```

Das Skript trägt den Mailserver ein, macht die Bestätigung zur Pflicht und gibt dem Dienstkonto der TrackerApp die Rechte `manage-users` und `view-users` im Realm `trackerapp`.

## MFA (Authenticator-App)

- **Freiwillig:** Jede Person richtet sie selbst ein: Kontomenü oben rechts → **Passwort und Zwei-Faktor-Anmeldung (MFA)** → **Authenticator-Anwendung einrichten** (Microsoft Authenticator, Google Authenticator, FreeOTP).
- **Für einzelne Personen vorschreiben:** Keycloak → Users → Person → **Required user actions** → **Configure OTP**.
- **Für alle vorschreiben:** Keycloak → Authentication → Required actions → **Configure OTP** als „Default Action“ einschalten.

## Kacheln und Kategorien

Kategorien ordnen die Einträge (Einstellungen → **Kategorien**). Kacheln sind davon getrennt (Einstellungen → **Kacheln**): Jede Kachel hat einen eigenen Titel, eine Position und zeigt die Einträge der angehakten Kategorien. Eine Kategorie kann auf mehreren Kacheln oder auf keiner liegen. Solange keine Kacheln eingerichtet sind, hat jede Kategorie automatisch ihre eigene.

## Status

Admins legen die Status unter Einstellungen → **Status** fest: Name (englisch und deutsch), Reihenfolge, Farbe, „Abgeschlossen (wie Erledigt)“ und die Kachelzeile. Abgeschlossene Einträge sind nie überfällig, bekommen keine Erinnerungen, werden durchgestrichen und können gelöscht werden. Status mit derselben Kachelzeile werden auf den Übersichtskacheln zusammengezählt, ohne Kachelzeile erscheinen sie dort nicht. Ein Status, den noch Einträge haben, wird mit „Verschieben und entfernen“ gelöscht: Seine Einträge bekommen den gewählten Status, mit je einem Protokolleintrag. Mindestens ein offener Status bleibt immer.

## Eintragsnummern

Jeder Eintrag hat eine eindeutige 5-stellige Nummer (10001–99999). Der Server vergibt sie beim Anlegen: immer die kleinste freie Nummer, Lücken durch gelöschte Einträge werden also zuerst wieder belegt. Beim Update auf diese Version werden vorhandene Einträge einmalig in der Reihenfolge ihres Anlegens durchnummeriert. Beim Import bleibt eine Nummer aus der Exportdatei erhalten, wenn sie noch frei ist; sonst bekommt der Eintrag die nächste freie.

## Entwürfe

Während ein Eintrag angelegt oder bearbeitet wird, sichert die Seite die Eingaben etwa jede Sekunde als Entwurf im Browser (localStorage), auch vor der Weiterleitung zur Anmeldung. Nach Absturz, Neuanmeldung oder Esc bietet sie den Entwurf über der Übersicht und im Eintrag an (**Wiederherstellen** / **Verwerfen**). Speichern, Abbrechen und Löschen entfernen ihn, sonst verfällt er nach 7 Tagen. Entwürfe gelten nur für diesen Browser, liegen dort unverschlüsselt und werden nur der Person gezeigt, die sie geschrieben hat. Hochgeladene Dateien ohne Eintrag löscht der Server deshalb erst nach 9 Tagen.

## Jobs, Mail und Abfragen

**Mailserver** (Einstellungen → **Mail**, nur Admins): SMTP-Server, Port, SSL, Benutzer, Kennwort und Absender. Das Kennwort wird mit AES-256-GCM verschlüsselt in der Datenbank gespeichert; der Schlüssel kommt aus `APP_SECRET` in `.env` (ohne `APP_SECRET` aus `OIDC_CLIENT_SECRET`). Wird `APP_SECRET` geändert, muss das Kennwort neu eingegeben werden. Ohne Eintrag hier gelten `SMTP_*` aus `.env`. Die Einstellungen gelten für Jobs und Erinnerungen; „Testmail senden“ prüft sie.

**Microsoft (Hotmail, Outlook.com, Microsoft 365) mit OAuth2:** Microsoft lehnt die Anmeldung mit Kennwort ab („basic authentication is disabled“). Dann unter Anmeldung „OAuth2 – Microsoft“ wählen:

1. Im Azure-Portal (portal.azure.com) unter **Microsoft Entra ID → App-Registrierungen → Neue Registrierung** eine App anlegen. Unterstützte Kontotypen: „Konten in einem beliebigen Organisationsverzeichnis und persönliche Microsoft-Konten“. Umleitungs-URI: Plattform **Web**, Adresse wie im Mail-Reiter angezeigt (`<PUBLIC_URL>/api/mail/oauth/callback`, lokal `http://localhost:8088/api/mail/oauth/callback`).
2. Unter **Zertifikate & Geheimnisse** einen neuen geheimen Clientschlüssel erstellen und den **Wert** kopieren (er wird nur einmal angezeigt; Ablaufdatum merken).
3. In der TrackerApp: SMTP-Server `smtp-mail.outlook.com` (Microsoft 365: `smtp.office365.com`), Port `587`, SSL von Anfang an **aus**, Anwendungs-ID und Geheimnis eintragen, Mandant `consumers` (Hotmail/Outlook.com) bzw. `organizations` oder die Mandanten-ID (Microsoft 365), **Speichern**.
4. **Mit Microsoft verbinden**, mit dem Postfach anmelden, das senden soll, und zustimmen. Danach steht dort „Verbunden als …“; Benutzer und Absenderadresse werden auf dieses Konto gesetzt.

Der Server holt sich damit selbst Zugriffstoken (Refresh-Token verschlüsselt gespeichert). Läuft der geheime Clientschlüssel ab oder wird die Zustimmung widerrufen, schlagen Jobs mit einer Meldung fehl: neuen Schlüssel eintragen bzw. neu verbinden. Bei Microsoft 365 muss „Authentifiziertes SMTP“ für das Postfach erlaubt sein.

**Jobs** (Einstellungen → **Jobs**): Ein Job wählt zu einer festen Zeit (täglich, werktags, an bestimmten Wochentagen oder monatlich an einem Tag, jeweils mit Uhrzeit, oder „regelmäßig alle …“ 5 Minuten bis 12 Stunden, wahlweise nur in einem Zeitfenster wie 07:00–20:00) Einträge aus und mailt sie an frei eingetragene Adressen (höchstens 20), als Tabelle im Mailtext (bis 500 Einträge) und als Excel-Datei im Anhang. Welche Spalten beide enthalten, und in welcher Reihenfolge, legt man pro Job unter „Spalten in Mail und Excel“ fest: Klick schaltet eine Spalte an oder ab, Ziehen (oder Alt+← / Alt+→) verschiebt sie, „Standard wiederherstellen“ setzt Auswahl und Reihenfolge zurück. „Privat“ steht immer direkt hinter „Zugewiesen an“; „Notizen“ ist wählbar, im Mailtext nur die erste Zeile. Die Reihenfolge der Einträge bestimmt `sortiere nach …` am Ende des Filters. Mitglieder legen eigene Jobs an und verwalten sie, Admins alle. „Jetzt ausführen“ sendet sofort; „Läufe“ zeigt die letzten 50 Läufe mit Ergebnis. Der Server prüft jede Minute, welche Jobs fällig sind; war er zur geplanten Zeit mehr als 6 Stunden nicht erreichbar, wird der Lauf als „verpasst“ vermerkt statt nachträglich gesendet. Im Betreff stehen Platzhalter zur Verfügung: `{name}`, `{count}`, `{overdue}`, `{date}`. Jeder Mail-Betreff beginnt automatisch mit `[TrackerApp] - ` (Jobs, Erinnerungen, Testmail, Mails von Keycloak); nur Termineinladungen behalten den Titel des Eintrags.

**Outlook-Termine** (Job-Art „Outlook-Termine“): Ist die Anmeldung mit Microsoft mit Kalender- bzw. To-Do-Zugriff verbunden, wird ein Eintrag wenige Sekunden nach dem Speichern oder Löschen abgeglichen (mehrere schnelle Speichervorgänge ergeben einen Abgleich). Der Job ist das Sicherheitsnetz: Er gleicht alle Einträge ab und holt Fehlgeschlagenes nach. Jeder Eintrag mit Haken **Outlook**, Auswahl „Termin“ und einem Datum oder einer Wiederholung (nicht abgeschlossen) wird ein Termin im Outlook-Kalender des Kontos, das unter Einstellungen → Mail mit Microsoft verbunden ist (Microsoft Graph, `/me/events`). Adressen unter „Zugewiesen an“ (ohne das eigene Konto) werden als Teilnehmer eingetragen; Einladungen, Aktualisierungen und Absagen verschickt Outlook selbst. Wiederkehrende Einträge werden eine Serie (Zeitzone W. Europe Standard Time), Einträge ohne Uhrzeit ganztägig, mit Uhrzeit so lang wie unter „Dauer der Termine mit Uhrzeit“ im Job eingestellt (Standard 15 Minuten; eine neue Dauer wird beim nächsten Lauf auf alle Termine mit Uhrzeit übertragen), mit Erinnerung 15 Minuten vorher; „Privat“ setzt den Termin auf privat. Im Termintext stehen die Notizen (formatiert, ohne Bilder) und Nummer und Link des Eintrags. Ändern sich Betreff, Fälligkeit, Wiederholung, „Privat“, Notizen oder Adressen, wird der Termin aktualisiert; Haken entfernt, Eintrag abgeschlossen, gelöscht oder ohne Datum: Der Termin wird gelöscht. Wurde der Termin in Outlook gelöscht, legt ihn die nächste Änderung des Eintrags neu an. Der Stand je Eintrag (Termin-ID) steht in `calendar_sync` und im Eintragsfenster unter „Zugewiesen an“. Monatstag 31 / letzter Tag: Outlook nimmt in kürzeren Monaten den letzten Tag; Tag 29 oder 30 lässt Outlook in kürzeren Monaten aus.

**Termin oder Aufgabe:** Neben dem Haken **Outlook** wählt man je Eintrag „Termin“ (Standard) oder „Aufgabe (To Do)“. Aufgaben kommen in Microsoft To Do, Liste „TrackerApp“ (wird beim ersten Mal angelegt); für Checklisten gilt dieselbe Wahl, „Aufgabe“ ist dort vorausgewählt. „Checkliste“ ist ein eigenes Häkchen neben „Fälligkeit“ und mit Datum, Wiederholung oder ohne beides möglich; mit Datum gelten Überfälligkeit und Erinnerungen wie bei jedem Eintrag, und als Termin kommt sie in den Kalender. Übertragen werden Titel, Notizen (als Text) mit Link, Wichtigkeit aus der Priorität (ASAP, sehr hoch, hoch → hoch; niedrig → niedrig) und der Fälligkeitstag. To Do kennt keine Uhrzeit: Sie steht im Text, die Erinnerung kommt 15 Minuten vorher, ohne Uhrzeit am Morgen des Tages (`REMINDER_MORNING_HOUR`). Ein Datum ist für Aufgaben nicht nötig. Adressen unter „Zugewiesen an“ werden bei Aufgaben nicht eingeladen. Beim Wechsel wird der Termin bzw. die Aufgabe entfernt und das andere angelegt; Teilnehmer eines Termins bekommen eine Absage. Haken entfernt oder Eintrag gelöscht: Die Aufgabe wird gelöscht.

**Bilder und Dateien:** Bilder in den Notizen und angehängte Dateien kommen als Anhänge an die Aufgabe bzw. den Termin; im Text steht an der Stelle des Bildes „[Bild: Dateiname]“. Tabellen stehen in Aufgaben als Text, in Terminen formatiert. Neue Dateien werden ergänzt, entfernte gelöscht; in To Do oder Outlook selbst hinzugefügte Anhänge bleiben unberührt. Höchstens 25 MB je Datei bei Aufgaben. Lehnt Microsoft eine Datei ab, steht das im Eintragsfenster unter „Zugewiesen an“, die Aufgabe bzw. der Termin selbst bleibt abgeglichen. Die Dateien liegen damit auch im jeweiligen Microsoft-Konto, und Teilnehmer eines Termins können sie erhalten.

**In To Do abhaken:** Die TrackerApp sieht alle 2 Minuten nach. Eine abgehakte Aufgabe schließt den Eintrag ab (Status „Erledigt“, sonst der erste abgeschlossene Status); im Protokoll steht „Microsoft To Do“. Nimmt man den Haken in To Do zurück, bekommt der Eintrag seinen vorherigen Status. Umgekehrt werden in der TrackerApp abgeschlossene Einträge in To Do abgehakt. Andere Änderungen in To Do (Titel, Datum, Notizen) werden nicht übernommen; eine dort gelöschte Aufgabe lässt den Eintrag offen. Wiederkehrende Einträge: Es gibt immer eine Aufgabe für den nächsten Termin; nach dem Abhaken legt die TrackerApp die folgende an, der Eintrag bleibt offen, bis die Regel endet.

Voraussetzung: Berechtigung **Tasks.ReadWrite** (Microsoft Graph, delegiert) in der App-Registrierung und neu verbinden; der Reiter Mail zeigt „To Do: ja“.

**Voraussetzung Kalender-Zugriff:** Mail-Versand per OAuth2 mit Microsoft (Einstellungen → Mail). In der App-Registrierung (Azure-Portal → App-Registrierungen → die App → API-Berechtigungen → Berechtigung hinzufügen → Microsoft Graph → Delegierte Berechtigungen) zusätzlich **Calendars.ReadWrite** eintragen, dann in der TrackerApp **Neu verbinden**. Der Reiter Mail zeigt danach „Kalender: ja“. Die SMTP-Einstellungen selbst bleiben unverändert. Termine, die die erste Version per Mail-Einladung verschickt hat, erhalten beim ersten Lauf eine Absage per Mail und werden als Kalendertermin neu angelegt.

**Zweites Microsoft-Konto** (Einstellungen → Mail, unten): Einträge, die der dort eingetragenen Adresse zugewiesen sind, kommen in den Kalender bzw. in To Do dieses Kontos, alle anderen in das Konto der Mail-Einstellungen. Es genügt, dass die Adresse eine von mehreren ist; die übrigen werden bei Terminen von dort eingeladen. Mails gehen weiter über das Konto der Mail-Einstellungen.

1. Im Azure-Portal mit dem Firmenkonto eine App registrieren: nur dieses Verzeichnis, Umleitungs-URI vom Typ **Web** wie im Mail-Reiter angezeigt, delegierte Berechtigungen **Calendars.ReadWrite**, **Tasks.ReadWrite**, **offline_access**. Viele Firmen verlangen dafür die Zustimmung der IT.
2. Unter **Zertifikate & Geheimnisse** einen geheimen Clientschlüssel erstellen und den **Wert** kopieren (Ablaufdatum merken).
3. In der TrackerApp Adresse, Mandant (Firmendomäne oder Mandanten-ID), Anwendungs-ID und Schlüssel eintragen, **Speichern**, dann **Mit Microsoft verbinden**.

Nach dem Verbinden ziehen die betroffenen Einträge um: Sie werden im alten Konto entfernt (Teilnehmer bekommen eine Absage) und im neuen angelegt. Ändert sich „Zugewiesen an“, zieht der Eintrag ebenso um. Läuft die Anmeldung ab, melden nur die Einträge dieses Kontos einen Fehler; nach „Neu verbinden“ holt der Outlook-Job alles nach. **Konto entfernen** verschiebt die Einträge zuerst in das andere Konto; ist das Konto nicht mehr erreichbar, lässt es sich trotzdem entfernen, die alten Termine und Aufgaben bleiben dann dort stehen.

Beispiel „jeden Werktag um 6:00 die überfälligen Einträge“: Wann = Werktags, um 06:00, Auswahl = `überfällig`.

**Filtersprache** (für Jobs und die Schaltfläche **Abfrage** über der Eintragsliste), deutsch oder englisch:

| Ausdruck | Bedeutung |
|---|---|
| `überfällig` / `overdue` | Fälligkeit überschritten, Status nicht abgeschlossen |
| `offen`, `abgeschlossen`, `wiederkehrend`, `privat` | nach Art des Status, mit Wiederholung bzw. als privat markiert |
| `prio >= hoch` | asap, sehr hoch, hoch, mittel, niedrig (`>=` heißt „mindestens so wichtig“) |
| `status = doing`, `status in (open, doing)` | Status-ID oder -Name |
| `kategorie = "Server"`, `firma ~ acme` | `~` enthält, `!~` enthält nicht |
| `zugewiesen ~ "anna@"`, `zugewiesen = leer` | Feld „Zugewiesen an“ (Mailadressen, getrennt mit `;`) |
| `fällig <= heute+7`, `fällig = leer` | Datum `2026-12-24`, `heute`, `heute-3`; `leer` = ohne Fälligkeit |
| `und`, `oder`, `nicht`, Klammern | Verknüpfung |
| `sortiere nach überfällig, fällig absteigend, prio` `max 50` | Reihenfolge und Anzahl, am Ende; nach Feldern und nach `überfällig`, `privat`, `wiederkehrend`, `offen`, `abgeschlossen` (die zutreffenden zuerst) |

**JavaScript** (nur Admins) für Fälle, die die Filtersprache nicht abdeckt: Der Code bekommt `items` und `today` und gibt die gewünschten Einträge (oder ihre Nummern) zurück, z. B. `return items.filter(i => i.overdue && i.prioRank <= 2);`. Er läuft in einer abgeschotteten QuickJS-Umgebung ohne Netz-, Datei- oder Datenbankzugriff, höchstens 3 Sekunden und 64 MB.

**Lokal testen:** `docker compose --profile mailtest up -d` startet Mailpit. In Einstellungen → Mail dann Server `mailpit`, Port `1025`, ohne SSL. Alle Mails erscheinen unter http://127.0.0.1:8025.

## Daten aus claude.ai übernehmen

1. In der claude.ai-Version: Einstellungen → Export → **JSON herunterladen**.
2. Datei auf den Server nach `./import/` kopieren.
3. `docker compose exec app node src/import.js /import/trackerapp-backup-JJJJ-MM-TT.json`
   (mit `--replace` werden vorhandene Einträge, Protokoll, Kategorien und Kacheln vorher geleert)

Der JSON-Export der Seite enthält keine Dateien. Mit Anhängen und Screenshots übernehmen: eine Exportdatei mit Liste `"files": [{"id", "file", "type", "size", "sha256"}]` und den Dateien daneben (z. B. `import/claude-export/trackerapp-export-claude.json` plus `import/claude-export/files/<id>.<endung>`). Die Dateien behalten ihre ID, Anhänge und Screenshots in Notizen funktionieren also weiter; Dateien, die kein Eintrag nutzt, werden übersprungen. Das Skript meldet, was fehlt. Personen im übernommenen Änderungsprotokoll erscheinen als „Jemand“, weil ihre claude.ai-Konten auf dem Server nicht existieren.

## Backup und Wiederherstellung

Täglich um `BACKUP_HOUR` Uhr nach `./backups` (aufbewahrt `BACKUP_KEEP_DAYS` Tage):
`trackerapp_<zeit>.dump`, `keycloak_<zeit>.dump`, `files_<zeit>.tar.gz`. Den Ordner `./backups` zusätzlich außerhalb der VM sichern.

Sofort sichern: `docker compose exec backup /bin/sh /backup.sh now`

Wiederherstellen (Beispiel):

```sh
docker compose stop app keycloak
docker compose exec -T db pg_restore -U trackerapp -d trackerapp --clean --if-exists < backups/trackerapp_<zeit>.dump
docker compose exec -T db pg_restore -U trackerapp -d keycloak --clean --if-exists < backups/keycloak_<zeit>.dump
docker compose run --rm -v "$PWD/backups:/b" --entrypoint sh app -c "cd /data && tar -xzf /b/files_<zeit>.tar.gz"
docker compose start keycloak app
```

Die Wiederherstellung einmal auf einer Test-VM ausprobieren.

## Umzug auf einen anderen Server

Zieht eine laufende Installation mit allen Daten um, z. B. vom Windows-PC mit Docker Desktop auf eine Linux-VM. Voraussetzungen des Servers: Ubuntu 24.04 LTS oder Debian 12, 2 vCPU, 4 GB RAM, 20 GB Platte. `tracker.example.com`, `user` und die Zeitangabe `2026-12-30_1410` sind Beispiele und durch eigene Werte zu ersetzen.

### 1. Vorbereiten

1. **Adresse:** DNS-Namen anlegen, der auf den Server zeigt; Ports 80 und 443 öffnen. Das HTTPS-Zertifikat holt Caddy selbst, wenn der Server aus dem Internet erreichbar ist. Rein interner Server: siehe Hinweise am Ende.
2. **Azure:** In der App-Registrierung unter **Authentication** die Redirect-URI `https://tracker.example.com/api/mail/oauth/callback` ergänzen.
3. **Admin-Konto:** Ein eigenes Konto anlegen, damit anmelden und es zum Admin machen. Testkonten in Keycloak deaktivieren, bevor der Server erreichbar ist.

### 2. Server: Docker und Projekt holen

```
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker $USER
```

Abmelden und wieder anmelden, dann:

```
git clone -b server https://github.com/thomas-kastner/TrackerApp.git ~/TrackerApp
```

### 3. Alter Rechner: anhalten, sichern, kopieren

Vorher offene Einträge speichern, denn Entwürfe im Browser ziehen nicht mit um. Im Projektordner (PowerShell):

```
docker compose stop app caddy
docker compose exec backup /bin/sh /backup.sh now
scp -r backups .env user@tracker.example.com:~/TrackerApp/
```

Die Ausgabe des Backups nennt die Zeitangabe für Schritt 5, z. B. `2026-12-30_1410`.

**Achtung:** Die App auf dem alten Rechner danach nicht mehr starten, sonst laufen Mail-Jobs und Outlook-Abgleich doppelt.

### 4. Server: Adresse eintragen

```
cd ~/TrackerApp && chmod 600 .env && nano .env
```

Nur diese Zeilen ändern:

```
SITE_ADDRESS=tracker.example.com
PUBLIC_URL=https://tracker.example.com
HTTP_PORT=80
HTTPS_PORT=443
```

**Achtung:** Alle Passwörter und `APP_SECRET` gleich lassen, sonst funktionieren die Keycloak-Anmeldung oder die gespeicherte Mail-Verbindung nicht mehr.

### 5. Server: Daten einspielen

```
TS=2026-12-30_1410
docker compose up -d --wait db
docker compose exec -T db pg_restore -U trackerapp -d trackerapp --clean --if-exists < backups/trackerapp_$TS.dump
docker compose exec -T db pg_restore -U trackerapp -d keycloak --clean --if-exists < backups/keycloak_$TS.dump
docker compose build app
docker compose run --rm --no-deps -v "$PWD/backups:/b:ro" --entrypoint sh app -c "cd /data && tar -xzf /b/files_$TS.tar.gz"
```

### 6. Server: neue Adresse in Keycloak

Ohne diesen Schritt scheitert die Anmeldung, weil Keycloak noch die alte Adresse erwartet. Bei `old` steht die bisherige `PUBLIC_URL`.

```
docker compose exec -T db psql -U trackerapp -d keycloak -v old=http://localhost:8088 -v new=https://tracker.example.com <<'EOF'
update redirect_uris set value = replace(value, :'old', :'new') where value like :'old' || '%';
update web_origins set value = replace(value, :'old', :'new') where value like :'old' || '%';
update client set root_url = replace(root_url, :'old', :'new') where root_url like :'old' || '%';
update client_attributes set value = replace(value, :'old', :'new') where value like :'old' || '%';
EOF
```

Es muss viermal `UPDATE 1` erscheinen.

### 7. Starten und prüfen

```
docker compose up -d
docker compose ps
```

1. `app`, `db` und `keycloak` stehen auf „healthy“.
2. Die Anmeldung unter der neuen Adresse klappt; Einträge und Anhänge sind da.
3. Unter **Einstellungen → Mail** funktioniert die Testmail. Falls nicht, Microsoft dort neu verbinden.

### 8. Zurück zum alten Rechner

Zuerst auf dem Server:

```
docker compose stop
```

Dann auf dem alten Rechner:

```
docker compose start app caddy
```

Die alte Installation ein bis zwei Wochen behalten. Dort **nie** `docker compose down -v` verwenden, das löscht die Daten.

### Hinweise zum Umzug

- **Nur intern erreichbar:** Im `Caddyfile` direkt nach der Zeile `{$SITE_ADDRESS::80} {` die Zeile `tls internal` ergänzen. Browser warnen, bis das Caddy-Stammzertifikat auf den PCs installiert ist.
- **Keycloak-Verwaltung:** Nur aus privaten Netzen erreichbar; andere Netze bei `ADMIN_ALLOW` in der `.env` eintragen.
- **Alte Outlook-Termine:** Ihr Link zeigt auf die alte Adresse, bis der jeweilige Eintrag geändert wird.
- **Backups:** `backups` und `.env` zusätzlich außerhalb des Servers sichern.
- **Stand der Prüfung (30.12.2026):** In einer temporären Kopie geprobt sind das Einspielen von Datenbanken und Anhängen und der Adresswechsel in Keycloak. Nicht geprobt sind ein echter Linux-Server, das HTTPS-Zertifikat, der vollständige App-Start dort und die Microsoft-Verbindung.

## Updates

```sh
git pull
docker compose up -d --build      # Datenbank-Migrationen laufen beim Start automatisch
docker compose pull db caddy && docker compose up -d   # Basis-Images aktualisieren (Keycloak: siehe unten)
```

Mit GitHub Actions baut jeder Push auf `main` und jedes Tag `v*` ein Image `ghcr.io/thomas-kastner/trackerapp`. Statt zu bauen, kann der Server dieses Image nutzen: `TRACKERAPP_IMAGE=ghcr.io/thomas-kastner/trackerapp`, `TRACKERAPP_VERSION=1.0.0`, dann `docker compose pull app && docker compose up -d app`.

### Keycloak aktualisieren

Keycloak ist nicht auf eine Version festgelegt (`KEYCLOAK_VERSION=latest`). Ein Neustart allein ändert nichts; eine neue Version kommt nur, wenn ein Admin sie auslöst:

1. Die TrackerApp sucht zweimal täglich nach neuen Versionen und zeigt sie Admins oben auf der Startseite an. Von Hand: Einstellungen → **Benutzer** → **Nach neuer Version suchen**.
2. **Aktualisieren…** → **Upgrade starten**. Ablauf: Backup, Download, Neustart mit Datenumstellung, Einrichtungsskript, Prüfung von Anmeldung und Kontenverwaltung. Einige Minuten sind keine neuen Anmeldungen möglich; wer angemeldet ist, kann weiterarbeiten.
3. Schlägt Neustart oder Prüfung fehl, werden alte Version und Datenbank von selbst wiederhergestellt. Änderungen an Konten zwischen Backup und Wiederherstellung (wenige Minuten) gehen dabei verloren.

Die Prüfung deckt Anmeldeseite und Kontenverwaltung ab, nicht jede Funktion. Vor größeren Versionssprüngen „Was ist neu“ lesen.

- **Auf einer Version bleiben:** `KEYCLOAK_VERSION=26.8.4` in `.env`, dann `docker compose up -d`. Der Hinweis entfällt. Nie eine ältere Version als die laufende eintragen, die Datenbank lässt sich nicht zurückstufen.
- **Ohne TrackerApp:** Backup machen, dann `docker compose build --pull keycloak && docker compose up -d keycloak && docker compose exec keycloak /bin/bash /setup.sh`.
- **Protokoll:** `docker compose logs updater`.
- **Sicherheit:** Der Dienst `updater` hat Zugriff auf den Docker-Socket und damit volle Kontrolle über den Rechner. Er hat deshalb kein Netzwerk, nimmt von der TrackerApp nur das Signal „Upgrade“ entgegen und führt nur die festen Schritte in `updater/updater.sh` aus. Wer das nicht möchte: `docker compose stop updater`; die TrackerApp zeigt neue Versionen dann nur noch an.

## Optionale Dienste

- **Virenscan:** in `.env` `CLAMAV_HOST=clamav`, dann `docker compose --profile clamav up -d`. Uploads mit Fund werden abgelehnt.
- **Erinnerungs-Mails:** Mailserver unter Einstellungen → Mail eintragen (oder `SMTP_*` in `.env`). Erinnert wird die Person, die den Eintrag angelegt hat: mit Uhrzeit `REMINDER_LEAD_MINUTES` vorher, ohne Uhrzeit morgens um 8 Uhr am Fälligkeitstag. Abschaltbar je Person unter Einstellungen → Meine Anzeige.
- **Monitoring:** `docker compose --profile monitoring up -d`, Uptime Kuma per SSH-Tunnel auf `127.0.0.1:3001`; Monitor auf `https://<host>/healthz`.

## Sicherheit

- Anmeldung nur über Keycloak; die App sieht keine Passwörter. Sitzungen liegen auf dem Server (Cookie HttpOnly, SameSite, über HTTPS mit `Secure`), Ablauf nach `SESSION_HOURS` bzw. `SESSION_IDLE_MINUTES` Inaktivität.
- Alle Rechte werden auf dem Server geprüft (Mitglied: anlegen/bearbeiten; Admin: löschen, Kategorien, Kacheln, Firmen, Benutzer, Protokoll löschen). Es bleibt immer mindestens ein Admin.
- Änderungen nur mit Kopfzeile `X-TrackerApp` und passender Herkunft (Schutz gegen CSRF); Rate Limits auf API und Anmeldung.
- Notizen werden auf dem Server bereinigt (nur Formatierung, eigene Bilder, https-Links). Content-Security-Policy ohne fremde Skripte; Schriften kommen vom eigenen Server (keine Anfragen an Google).
- Uploads: nur erlaubte Typen, Prüfung der Dateisignatur, Größenlimit, optional Virenscan; Auslieferung nur an angemeldete Personen, ohne Skriptausführung.
- Erlaubte Dateitypen legen Admins unter Einstellungen → **Dateitypen** fest (Bilder, PDF, Video, Text, Office, Office alt/mit Makros, Outlook, Archive; Standard ohne alte Office-Formate, Makros und Archive). Eigene Endungen sind möglich: ohne Inhaltsprüfung, immer als Download; Programme, Skripte und Webseiten (exe, bat, js, html …) sind gesperrt. Gespeichert in `settings` unter `fileTypes`; ohne Eintrag gelten die Standards.
- Das Änderungsprotokoll schreibt der Server selbst (wer, wann, was).
- Das SMTP-Kennwort wird verschlüsselt gespeichert und nie an die Seite zurückgegeben. JavaScript-Filter dürfen nur Admins anlegen; sie laufen abgeschottet (QuickJS) mit Zeit- und Speichergrenze.

## Datenschutz (DSGVO)

- Personenbezogen gespeichert: Name, Benutzername, E-Mail, Rolle, letzte Nutzung, Änderungsprotokoll.
- Aufbewahrung des Protokolls: `LOG_RETENTION_DAYS` (0 = unbegrenzt) und die Löschfunktion nach Zeitraum im Protokoll.
- Ins Verarbeitungsverzeichnis aufnehmen; Hosting-Standort und Zugriff auf Backups festlegen.

## Lokal testen (Windows mit Docker Desktop)

In `.env`: `SITE_ADDRESS=:80`, `PUBLIC_URL=http://localhost:8088`, `HTTP_PORT=8088`, dann `docker compose up -d --build` und `http://localhost:8088` öffnen. Die Seite ist auch unter `/trackerapp` und `/trackerapp.html` erreichbar (z. B. für ein Lesezeichen); nach der Anmeldung landet man wieder auf der aufgerufenen Adresse.
