# Як впровадити harness в організації

Для техліда або платформної команди. Файли в цій теці є шаблонами: заміни `YOUR-ORG` і `FULL_COMMIT_SHA`.

## Порядок

1. **Один проєкт, лише локально.** Додай `harness.config.json` у головну гілку, постав плагін розробникам, які погодились. Дивись, що він зупиняє даремно.
2. **CI без блокування.** Підключи [gate](../.github/workflows/gate.yml), але ще не роби його обов'язковим. Виправ хибні тривоги.
3. **CI обов'язковий.** Червоний PR не зливається. Лише з цього кроку harness щось гарантує.
4. **Налаштування для всіх.** Постав [managed-settings.json](managed-settings.json): плагін увімкнено, вимкнути його розробник не може.
5. **Наступні проєкти** по одному, з тим самим комітом harness.

## Що чим зупиняється

| Ризик | Що тримає | Де налаштувати |
| --- | --- | --- |
| Вимкнений чи видалений тест, змінені заморожені файли | job `integrity`: код PR не запускається | gate |
| Червоні тести, типи, lint | job `checks` | gate |
| PR змінює правила, за якими його судять | конфіг береться з базової гілки | gate |
| PR змінює сам workflow | правило організації або власники коду | ruleset, [CODEOWNERS](CODEOWNERS.example) |
| Розробник вимикає плагін чи хуки | `enabledPlugins`, `allowManagedHooksOnly` | managed settings |
| Агент працює без запитань | `disableBypassPermissionsMode` | managed settings |
| Команда агента читає ключі з домашньої теки | `sandbox.filesystem.denyRead` | managed settings |
| Команда агента виходить із sandbox | `allowUnsandboxedCommands: false`, `failIfUnavailable` | managed settings |
| Плагін з іншого джерела | `strictKnownMarketplaces` з фіксованим комітом | managed settings |

`managed-settings.json` кладуть у `/Library/Application Support/ClaudeCode/` на macOS, `/etc/claude-code/` на Linux і WSL, `C:\Program Files\ClaudeCode\` на Windows. Потрібен Claude Code 2.1.295 або новіший: у старішому guard, який завис, пропускає дію.

## Workflow, який PR не може змінити

Workflow, що лежить у самому проєкті, PR може переписати: наприклад, прибрати виклик gate. Тому є два варіанти.

| | Правило організації (краще) | Власники коду |
| --- | --- | --- |
| Як | [required-workflow.yml](required-workflow.yml) лежить в окремому репозиторії, а ruleset організації вимагає «Require workflows to pass before merging» | gate викликає workflow самого проєкту, а `/.github/` захищено через CODEOWNERS і захист гілки |
| Хто може обійти | адміністратор організації | власник коду, якщо неуважно схвалить зміну `.github/` |
| Тариф GitHub | це правило описано в документації Enterprise Cloud; для Team його там немає, тож перевір у своїй організації | приватні репозиторії: Pro, Team або Enterprise |

Вимагай обидва jobs: `integrity` і `checks`. Прямий push у головну гілку треба закрити.

Документація GitHub: [доступні правила](https://docs.github.com/en/enterprise-cloud@latest/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets), [тарифи](https://docs.github.com/en/get-started/learning-about-github/githubs-plans).

Якщо репозиторій harness приватний, дозволь доступ до його workflow (Settings → Actions → General → Access) і передай `harness-token` з правом лише читати цей репозиторій: звичайний токен job бачить тільки свій проєкт.

## Коли тест справді треба видалити

1. Інша людина, не автор PR, робить рев'ю **Approve** і пише окремим рядком: `harness approve шлях/до/файлу.test.ts`.
2. Перезапускає job `integrity`: саме рев'ю його не запускає.
3. Файл стає `LOOK … accepted by a person`, вирок зелений. Новий push скасовує погодження.

GitHub не дає автору схвалити власний PR, тож агент, який працює від імені розробника, сам собі цього не дозволить. Але якщо в агента є токен іншої людини, він зможе.

## Хто за що відповідає

| Що | Власник |
| --- | --- |
| Репозиторій harness, коміт, на який усі посилаються, managed settings | платформна команда |
| Ruleset, захист гілок, токени | адміністратор GitHub |
| `harness.config.json`: перевірки, заморожені файли | техлід проєкту, зміна через рев'ю |
| Погодження видалених тестів | рев'юер, не автор PR |

## Межі

- **`checks` запускає код PR** на тій самій машині, тому зловмисний код може підробити результат цього job. `integrity` він підробити не може. Секретів у job не передавай.
- **Послаблений тест** (`expect(true)`), змінені налаштування інструментів і файли, що запускають перевірки, gate лише показує. Рядки `LOOK` має прочитати рев'юер.
- **Перше підключення:** поки `harness.config.json` не в базовій гілці, PR судиться за власним файлом. Це видно в першому рядку звіту.
- **Merge queue** не підтримано: погодження з рев'ю там не читаються.
- **Контейнер:** [devcontainer](devcontainer/devcontainer.json) послаблює seccomp і AppArmor контейнера, бо інакше bubblewrap не стартує. Firewall у ньому немає; приклад із firewall є в [документації Claude Code](https://code.claude.com/docs/en/devcontainer).
