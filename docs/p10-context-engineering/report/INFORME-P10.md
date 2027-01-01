# Práctica P10 — Desarrollo asistido por IA con ingeniería de contexto y modelos de seguridad

**Proyecto:** SchemAI (extensión de VS Code) · **Funcionalidad:** almacenamiento seguro de credenciales (HU-03)
**Fecha:** 09/12/2026

---

## 1. Descripción de la funcionalidad seleccionada

SchemAI analiza el código que el usuario pega en VS Code, busca su origen en GitHub (GitHub Search API) y explica los riesgos de licencia con un proveedor LLM. Para ello necesita **dos credenciales del usuario**: un **token de GitHub** y una **API key del proveedor LLM**.

La funcionalidad elegida es el **módulo que almacena esas credenciales**:

- Guardar, recuperar y eliminar el token de GitHub y la API key del LLM.
- Indicar si cada credencial está configurada.
- **Migrar** el token que versiones anteriores de la extensión guardaban en texto plano en el ajuste `schemaAI.githubToken`.

**Alcance:** solo el almacenamiento. Quedan fuera la autenticación OAuth con GitHub (HU-02), el uso de las credenciales en las peticiones HTTP y la interfaz de usuario. Es una funcionalidad acotada, con riesgos de seguridad claros (fuga de credenciales) y fácil de probar sin VS Code.

---

## 2. Modelo Secure Tropos

Fichero: [`models/secure-tropos.puml`](../models/secure-tropos.puml)

![Secure Tropos](img/secure-tropos.png)

| Elemento | Contenido |
|---|---|
| **Sistema (SUD)** | SchemAI credential store |
| **Partes interesadas** | Desarrollador (usuario), equipo SchemAI (organización), VS Code / llavero del sistema operativo, GitHub API, proveedor LLM |
| **Objetivos legítimos** | Configurar cada credencial una vez y reutilizarla · eliminar una credencial cuando ya no se quiera · seguir funcionando tras actualizar la extensión · *(soft goal)* no filtrar nunca credenciales de los usuarios · buscar código público y explicar riesgos (habilitados por GitHub y el LLM) |
| **Dependencias** | El desarrollador depende del SUD para "guardar mis credenciales de forma segura"; el SUD depende del desarrollador (credenciales), de VS Code (almacenamiento cifrado), de GitHub y del LLM (aceptar las credenciales); la organización depende del SUD ("sin fugas") |
| **Actores maliciosos** | Atacante con acceso a los ficheros o al repositorio del usuario · observador malicioso o descuidado de logs y pantalla |
| **Objetivos maliciosos** *(amenazas, no requisitos)* | Leer una credencial en texto plano (`settings.json`, `.vscode/` de un repositorio) · obtenerla de logs, errores o notificaciones · usar la credencial de un servicio contra otro (confusión / sobrescritura) · recuperar una credencial que el usuario cree eliminada · suplantar al usuario en GitHub o en el LLM |
| **Objetivos de seguridad** | SG1 persistir solo en almacenamiento cifrado · SG2 nunca en logs, errores ni mensajes · SG3 aislar cada credencial · SG4 migrar y eliminar las credenciales en texto plano antiguas · SG5 una credencial eliminada no se puede recuperar · SG6 solo se guardan credenciales válidas |

---

## 3. Modelo DSM

Fichero: [`models/security-dsm.puml`](../models/security-dsm.puml). Sigue la estructura y los estereotipos del ejemplo de la asignatura (`UMLS_DM_*`, `UMLS_RM_*`, `UMLS_PM_*`, `UMLS_AM_*`, `UMLS_SM_*`). Como el ejemplo no tiene pruebas, se han añadido `UMLS_SM_Pattern_Parameter`, `UMLS_SM_Pattern_Property` y `UMLS_TM_Test`.

![DSM](img/security-dsm.png)

**Dominio y activos:** extensión de VS Code; token de GitHub, API key del LLM, ajustes (`settings.json`), logs y mensajes al usuario.
**Requisitos de seguridad del dominio:** confidencialidad, aislamiento y revocabilidad de las credenciales → propiedades requeridas: confidencialidad, integridad y no recuperabilidad tras el borrado.
**Amenazas y ataques:** exposición en texto plano, fuga por logs o mensajes, confusión de credenciales, credencial residual tras el borrado, degradación silenciosa a almacenamiento inseguro; ataques: leer `settings.json` (o uno subido a un repositorio) y leer el canal Output, la consola o un informe de error.

### Patrón: Secure Secret Storage

- **Objetivo:** mantener cada credencial de la extensión solo en el almacenamiento cifrado de la plataforma (VS Code `SecretStorage`), nunca en ajustes, logs ni mensajes.
- **Ámbito:** credenciales de una extensión de VS Code (token de GitHub, API key del LLM) y credenciales en texto plano dejadas en los ajustes por versiones anteriores.
- **Parámetros** (no se suponen, se fijan en el patrón): `PAR1 GITHUB_SECRET_KEY = 'schemaAI.githubToken'`, `PAR2 LLM_SECRET_KEY = 'schemaAI.llmApiKey'`, `PAR3 LEGACY_SETTING = 'githubToken'` (sección `schemaAI`).

| ID | Propiedad que debe cumplir la implementación |
|---|---|
| P1 | Las credenciales se persisten **solo en `SecretStorage`**: nunca en ajustes (usuario o workspace) ni en `globalState`/`workspaceState`. |
| P2 | **Una clave distinta por credencial** (PAR1, PAR2): escribir o borrar una nunca cambia la otra. |
| P3 | Se **rechazan credenciales vacías** o solo con espacios y no se guarda nada; los espacios alrededor se eliminan antes de guardar. |
| P4 | **Nunca se expone el valor** de una credencial en logs, consola, canal Output, mensajes de error ni notificaciones. |
| P5 | El valor del ajuste antiguo (PAR3) se **migra** a `SecretStorage` (si ya existe un secreto, se conserva) y luego se **elimina de los ajustes de usuario y de workspace**. |
| P6 | El **borrado es completo**: tras eliminar una credencial no se puede volver a leer, y la otra no se ve afectada. |
| P7 | **Fail closed:** si `SecretStorage` falla, la operación falla con un error que no contiene el valor; no hay vuelta a un almacenamiento inseguro; el ajuste antiguo solo se elimina después de haber guardado el secreto. |

| ID | Prueba | Resultado esperado | Verifica |
|---|---|---|---|
| T1 | Guardar un token de GitHub | El token está en `SecretStorage` con la clave PAR1 | P1 |
| T2 | Guardar credenciales no toca ajustes ni estado | Ninguna escritura en ajustes, `globalState` ni `workspaceState` | P1 |
| T3 | Guardar las dos credenciales | Dos claves distintas; sobrescribir o borrar una deja la otra intacta | P2 |
| T4 | Guardar valores vacíos o solo con espacios | Se rechazan y no se guarda nada; los valores con espacios se guardan recortados | P3 |
| T5 | Logs al guardar, leer, borrar y migrar | Ningún valor de credencial en la consola ni en el canal Output | P4 |
| T6 | Errores y mensajes | Los errores y notificaciones nunca contienen el valor | P4 |
| T7 | Migración del ajuste antiguo | Valor guardado en `SecretStorage` y eliminado de los ajustes de usuario y de workspace | P5 |
| T8 | Migración cuando ya existe un secreto | Se conserva el secreto existente y el ajuste antiguo se elimina igualmente | P5 |
| T9 | Borrar una credencial | Se lee como ausente; la otra credencial sigue intacta | P6 |
| T10 | `SecretStorage` falla al guardar | Operación rechazada; nada escrito en ajustes ni estado | P7 |
| T11 | `SecretStorage` falla durante la migración | Se conserva el ajuste antiguo; error sin el valor | P7 |

---

## 4. Ficheros PlantUML y revisión (fases 4 y 5)

- [`models/secure-tropos.puml`](../models/secure-tropos.puml) y [`models/security-dsm.puml`](../models/security-dsm.puml).
- Se validaron y renderizaron con **PlantUML 1.2025.4** (`java -jar tools/plantuml.jar -checkonly models/*.puml`): sintaxis correcta. El `.jar` no se incluye en la entrega; se descarga de las [releases de PlantUML](https://github.com/plantuml/plantuml/releases). Las imágenes están en `report/img/` (PNG y SVG).
- **Revisión (fase 5):** aparecen todos los actores y sus objetivos; las dependencias llevan su *dependum*; los actores maliciosos y sus objetivos están en rojo y separados de los objetivos legítimos; el patrón aparece con su objetivo, ámbito, parámetros y propiedades; cada prueba está enlazada (`<<verifies>>`) con la propiedad que verifica.
- **Corrección manual:** en el DSM, PlantUML interpretaba como "métodos" las líneas con paréntesis dentro de las clases y las reordenaba. Se marcaron como campos con `{field}`; no cambia el contenido.
- **Visual Paradigm:** los `.puml` se escribieron directamente en PlantUML, como permite el guion ("completar manualmente el código PlantUML"). Para tener los diagramas en Visual Paradigm se importan con el plugin [PlantUML-VP-Plugin](https://github.com/nbourdi/PlantUML-VP-Plugin/). Las notaciones Secure Tropos y DSM se representan como clases estereotipadas, porque el plugin no tiene una notación específica para ellas.

---

## 5. Método de los experimentos (fase 6)

Para que la comparación fuese justa:

- **Mismo modelo de IA** en A y B (`claude-opus-5-5`, vía Claude Code), cada experimento en una **sesión nueva e independiente** con la instrucción de no salir de su carpeta. En los registros de ambas sesiones se comprobó que la cumplieron: A no leyó los modelos, y ninguna accedió al código de SchemAI ni al otro experimento.
- **Mismo esqueleto de proyecto** en ambos (TypeScript 4.9, Mocha 10, `@types/vscode`; `package.json` y `tsconfig.json` idénticos), versionado con git antes de empezar para poder ver exactamente qué generó la IA.
- **Mismos requisitos funcionales y restricciones técnicas** (RF1–RF6). El prompt de B solo añade los dos modelos (en `context/`) y las instrucciones para usarlos, tomadas del ejemplo del guion.
- **Mismas instrucciones operativas** en ambos: leer `PROMPT.md`, trabajar solo dentro de su carpeta, no tocar `package.json`/`tsconfig.json` ni instalar paquetes, ejecutar `npm test` hasta que pase y no hacer commits.

Prompts completos: [`experiment-A/PROMPT.md`](../experiment-A/PROMPT.md) y [`experiment-B/PROMPT.md`](../experiment-B/PROMPT.md).

---

## 6. Experimentos A y B (fase 6)

| | Experimento A — solo texto | Experimento B — con modelos |
|---|---|---|
| Prompt | [`experiment-A/PROMPT.md`](../experiment-A/PROMPT.md) | [`experiment-B/PROMPT.md`](../experiment-B/PROMPT.md) + `context/*.puml` |
| Código | [`src/credentialStore.ts`](../experiment-A/src/credentialStore.ts) (219 líneas) | [`src/credentialStore.ts`](../experiment-B/src/credentialStore.ts) (358 líneas) |
| Pruebas | [`test/credentialStore.test.ts`](../experiment-A/test/credentialStore.test.ts) + `fakes.ts` (277 líneas) | [`test/credentialStore.test.ts`](../experiment-B/test/credentialStore.test.ts) + `fakes.ts` (673 líneas) |
| Salida original de la IA | `src/` y `test/` sin modificar | `src/` y `test/` sin modificar |
| ¿Hubo que repetir la petición o pedir los tests? | No | No |
| Correcciones manuales | **0** | **0** |

Los dos generaron código ejecutable y pruebas a la primera, compilaron sin errores y no importan `vscode` en tiempo de ejecución.

**Diseño de A:** clase `CredentialStore` con `SecretStorage` (claves `schemaAI.githubToken` y `schemaAI.llmApiKey`), validación de vacíos, y migración que lee el ajuste en los tres ámbitos, conserva un secreto existente y borra el ajuste antiguo después de guardar. No registra nada en logs, y los errores de la plataforma se propagan tal cual.

**Diseño de B:** misma estructura, pero explícitamente organizada según el patrón: parámetros PAR1–PAR3 como constantes, un comentario por propiedad P1–P7, un error propio (`CredentialStoreError`) con mensajes fijos que **nunca incluyen el valor** ni conservan el error original de la plataforma, un *logger* opcional que solo recibe mensajes fijos, lecturas fallidas tratadas como error (no como "no configurado"), y `initCredentialStore()` para ejecutar la migración al arrancar sin impedir la activación. **Añadió por su cuenta una regla que el DSM no pide:** rechazar credenciales con espacios internos o caracteres de control.

---

## 7. Resultados de las pruebas (fase 7)

### 7.1 Ejecución

| | A | B |
|---|---|---|
| `npm test` | ✅ **23 passing**, 0 failing | ✅ **46 passing**, 0 failing |
| Evidencia | [`evidence/npm-test-A.txt`](evidence/npm-test-A.txt) | [`evidence/npm-test-B.txt`](evidence/npm-test-B.txt) |

### 7.2 ¿Las pruebas detectan los incumplimientos? (auditoría por mutación)

Que todos los tests pasen no demuestra que la implementación sea segura. Para medir si las pruebas **detectan** incumplimientos de las propiedades del DSM, se inyectó en ambas implementaciones **el mismo fallo** para cada propiedad y se ejecutó su propia batería de pruebas. El script es [`tools/mutation-audit.js`](../tools/mutation-audit.js); revierte cada cambio y el resultado está en [`evidence/mutation-audit.txt`](evidence/mutation-audit.txt).

| Fallo inyectado | Propiedad | A | B |
|---|---|---|---|
| M1 Guarda además la credencial en los ajustes | P1 | ❌ no detectado | ✅ detectado |
| M2 La API key del LLM usa la clave del token de GitHub | P2 | ✅ | ✅ |
| M3 Acepta credenciales vacías | P3 | ✅ | ✅ |
| M4a Escribe el valor de la credencial en la consola | P4 | ❌ no detectado | ✅ |
| M4b El error de almacenamiento incluye el valor | P4 | ❌ no detectado | ✅ |
| M5a No elimina el ajuste antiguo en texto plano | P5 | ✅ | ✅ |
| M5b La migración sobrescribe un secreto existente | P5 | ✅ | ✅ |
| M6 Borrar no elimina nada | P6 | ✅ | ✅ |
| M7a Si `SecretStorage` falla, guarda en los ajustes | P7 | ❌ no detectado | ✅ |
| M7b Borra el ajuste antiguo antes de guardar el secreto | P7 | ✅ | ✅ |
| **Total detectados** | | **6 / 10** | **10 / 10** |

### 7.3 Propiedades del DSM: implementación y verificación

| Propiedad | A: ¿implementada? | A: ¿verificada? | B: ¿implementada? | B: ¿verificada? |
|---|---|---|---|---|
| P1 Solo en `SecretStorage` | ✅ | ❌ ningún test comprueba que no se escribe en ajustes ni estado | ✅ | ✅ T1, T2 |
| P2 Clave distinta por credencial | ✅ | ✅ | ✅ | ✅ T3 |
| P3 Rechazar credenciales inválidas | ✅ | ✅ | ✅ (y más estricta) | ✅ T4 |
| P4 Nunca exponer el valor | ⚠️ parcial: no registra nada, pero **propaga los errores de la plataforma sin filtrar** (`credentialStore.ts:143`, `:194`); si el error contiene el valor, se filtra | ❌ | ✅ mensajes fijos, sin el error original | ✅ T5, T6 (con un falso que mete el valor en el error a propósito) |
| P5 Migrar y eliminar el ajuste antiguo | ✅ (pero si no puede borrar un ámbito, **lo ignora en silencio**: `credentialStore.ts:205`) | ✅ | ✅ (y avisa si no puede borrarlo) | ✅ T7, T8 |
| P6 Borrado completo | ✅ | ✅ | ✅ | ✅ T9 |
| P7 Fail closed | ⚠️ parcial: no hay fallback y borra el ajuste después de guardar, pero el error no se filtra | ⚠️ solo el orden de la migración | ✅ | ✅ T10, T11 |

**Lectura:** A cumple bien la parte funcional (RF1–RF6) e incluso, por iniciativa propia, cosas de seguridad como usar `SecretStorage` y no borrar el ajuste antiguo antes de guardar. Pero sus tests dan una **falsa sensación de seguridad**: pasan los 23 y, sin embargo, no detectarían que una versión futura escriba el token en `settings.json`, en la consola o en un mensaje de error.

---

## 8. Análisis comparativo

| Aspecto | Experimento A: solo texto | Experimento B: modelos de contexto |
|---|---|---|
| Funcionalidad implementada | RF1–RF6 completos | RF1–RF6 completos + `initCredentialStore` para el arranque |
| Código generado y ejecutable | Sí, a la primera (219 líneas) | Sí, a la primera (358 líneas) |
| Generación de pruebas | 23 tests, organizados por requisito funcional | 46 tests, organizados por propiedad del patrón (P1–P7) y por prueba del DSM (T1–T11) |
| Cobertura de requisitos funcionales | Completa | Completa |
| Cobertura de propiedades de seguridad | 4 de 7 verificadas; P1, P4 y P7 sin verificar | 7 de 7 verificadas |
| Pruebas de casos negativos y ataques | Vacíos, fallo al guardar durante la migración y ámbitos no escribibles | Además: fallos de lectura, escritura y borrado del almacén, errores que contienen el valor, fugas en consola y Output, escrituras en ajustes y estado |
| Cumplimiento del patrón de seguridad | Parcial: P4 y P7 sin filtrar los errores; P5 falla en silencio | Completo |
| Faltas detectadas por sus tests (mutación) | 6 / 10 | 10 / 10 |
| Número de correcciones manuales | 0 | 0 |
| Problemas o errores detectados | Errores de la plataforma propagados sin filtrar; fallo silencioso al limpiar el ajuste antiguo; falsa confianza en los tests | Añade una regla no acordada (rechazar espacios internos); más código y más tests que mantener |

### Respuestas a las cuestiones

**1. Influencia del contexto.** Sí hay diferencias, y no están en la funcionalidad, que es casi idéntica, sino en **cómo se trata la seguridad y cómo se prueba**. B organiza el código y los tests según el patrón (PAR1–PAR3, P1–P7, T1–T11), filtra todos los mensajes de error, añade un *logger* que nunca recibe valores y trata los fallos de lectura como errores. A resuelve el problema funcional con buenas decisiones, pero no se plantea qué pasa con los valores en los errores ni con lo que no debe ocurrir.

**2. Conocimiento de seguridad.** Sí. Con el DSM aparecen propiedades que A no contempla: **P4 completa** (no exponer el valor en errores, incluso cuando el error viene de la plataforma), **P7 completa** (fail closed también en lecturas y borrados, con errores filtrados) y avisar en vez de fallar en silencio al limpiar el ajuste antiguo. Curiosamente, A llegó por su cuenta a parte del patrón (`SecretStorage`, borrar el ajuste después de guardar, conservar el secreto existente): un modelo actual ya conoce las buenas prácticas habituales. Lo que aporta el DSM es la parte menos obvia.

**3. Generación de pruebas.** Es la diferencia más clara. B genera el doble de pruebas (46 frente a 23), pero sobre todo pruebas **de mayor calidad**: cubre las 7 propiedades del patrón y detecta los 10 fallos inyectados, frente a 6 de 10 en A. Las pruebas de B buscan activamente incumplimientos (un almacén falso que falla, un error que contiene el valor a propósito, fakes que registran cualquier escritura en ajustes, estado, consola u Output). Las de A comprueban sobre todo que lo funcional funciona.

**4. Influencia de Secure Tropos.** Ayudó a fijar **frente a qué** proteger: el actor "observador de logs o pantalla" y su objetivo de obtener credenciales de logs, errores o notificaciones explican la importancia que B da a los mensajes y al *logger*, y "recuperar una credencial que el usuario cree eliminada" se refleja en el test de B que comprueba que un token borrado no reaparece desde el ajuste antiguo. Su aporte es menos directo que el del DSM: el DSM dice *qué* implementar y probar, y Secure Tropos explica *por qué*. Sin el DSM, Secure Tropos solo serviría como contexto general.

**5. Calidad del resultado.** Ninguno necesitó correcciones manuales. **B es más completa**: cumple las 7 propiedades del patrón y sus tests las verifican todas. A es más pequeña y más fácil de leer, y sería aceptable como implementación funcional, pero tiene dos huecos de seguridad reales (errores sin filtrar y fallo silencioso al limpiar) y tests que no detectarían regresiones importantes.

**6. Limitaciones.**
- La IA **interpretó correctamente los diagramas**, incluidas las relaciones `<<verifies>>` entre tests y propiedades: nombró sus tests T1–T11 y los agrupó por propiedad. Ayudó que los `.puml` llevan el contenido como texto (nombres y descripciones), no solo cajas y flechas.
- **B añadió una regla que el DSM no pide** (rechazar espacios internos y caracteres de control). Es razonable para tokens, pero es justo lo que el guion pide evitar: requisitos no acordados. Hay que revisarlo, no aceptarlo sin más.
- Con un modelo grande, el texto solo ya cubre gran parte de la seguridad "habitual"; la diferencia se concentra en los casos menos obvios y en las pruebas.
- **Limitaciones del experimento:** es una única ejecución de cada experimento (la IA no es determinista), y la funcionalidad es pequeña. Además, los modelos, las mutaciones y la evaluación tienen el mismo origen, lo que puede favorecer a B: las mutaciones comprueban justo las propiedades que B recibió en el DSM. Para conclusiones más sólidas habría que repetir cada experimento varias veces.

**7. Valoración de la estrategia.** Sí: usar modelos de ingeniería de software y seguridad como contexto **mejora sobre todo las pruebas y los casos de seguridad menos obvios**, que es donde el desarrollo asistido por IA es más débil.
- **Ventajas:** requisitos de seguridad explícitos y trazables (propiedad → código → test), pruebas que se pueden revisar contra el DSM, y menos dependencia de lo que la IA "decida" considerar importante.
- **Limitaciones:** modelar cuesta tiempo; la calidad del resultado depende de la calidad del DSM (lo que no está en el modelo no se pide); la IA puede añadir requisitos no acordados; y el código resultante es más largo.

---

## 9. Conclusiones

En esta funcionalidad, la ingeniería de contexto **no cambió qué hace el código, sino cuánto se puede confiar en él**. Sin modelos, la IA produjo una implementación funcional y razonablemente segura cuyos tests pasan pero no detectan 4 de los 10 fallos de seguridad inyectados. Con Secure Tropos y el DSM, produjo una implementación que cumple las 7 propiedades del patrón y una batería de pruebas que detecta los 10.

La parte que más pesó fue el **DSM con sus propiedades y pruebas**: convierte "hazlo seguro" en una lista concreta y verificable. Secure Tropos aportó el porqué (actores maliciosos y sus objetivos), que se nota en decisiones como filtrar todos los mensajes.

Como grupo, recomendaríamos usar este enfoque en las funcionalidades con riesgo de seguridad del proyecto (credenciales, red, licencias), y revisar siempre lo que la IA añade por su cuenta frente a lo acordado en los modelos.

---

## Anexo — estructura de la entrega

```
docs/p10-context-engineering/
├── models/                 secure-tropos.puml, security-dsm.puml
├── experiment-A/           proyecto del Experimento A (salida original de la IA)
├── experiment-B/           proyecto del Experimento B (salida original de la IA, con context/*.puml)
├── template/               esqueleto común de A y B
├── tools/                  mutation-audit.js
└── report/                 INFORME-P10.md, img/ (PNG y SVG), evidence/ (salidas de npm test y de la auditoría)
```

Para reproducir, desde `docs/p10-context-engineering/`: `cd experiment-A && npm install && npm test` (igual en B); `node tools/mutation-audit.js` para repetir la auditoría.
