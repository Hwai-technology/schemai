Desarrolla un módulo de almacenamiento de credenciales para SchemAI, utilizando los dos modelos PlantUML adjuntos (`context/secure-tropos.puml` y `context/security-dsm.puml`) como fuentes de conocimiento adicionales.

**Descripción del sistema.** SchemAI es una extensión de Visual Studio Code escrita en TypeScript que detecta el código que el usuario pega en el editor, busca su posible origen en GitHub mediante la GitHub Search API y explica los riesgos de licencia con un proveedor LLM. Para ello la extensión necesita dos credenciales del usuario: un token de GitHub y una API key del proveedor LLM.

**Funcionalidad.** Almacenamiento de las credenciales de la extensión.

**Requisitos funcionales.**
- RF1. Guardar el token de GitHub del usuario.
- RF2. Recuperar el token de GitHub guardado, o indicar que no hay ninguno.
- RF3. Eliminar el token de GitHub guardado.
- RF4. Guardar, recuperar y eliminar la API key del proveedor LLM.
- RF5. Indicar si cada credencial está configurada.
- RF6. Las versiones anteriores de la extensión guardaban el token de GitHub en el ajuste de configuración `schemaAI.githubToken`. Al iniciarse, el módulo debe migrar ese token al nuevo almacenamiento para que el usuario no tenga que volver a introducirlo.

**Restricciones técnicas.**
- TypeScript 4.9 en modo `strict`, Node.js, módulos CommonJS.
- El código del módulo va en `src/` y las pruebas en `test/`.
- Pruebas automatizadas con Mocha y el módulo `assert` de Node; se ejecutan con `npm test`.
- El módulo debe poder probarse con Mocha fuera de VS Code: las APIs de VS Code que use (por ejemplo, el `ExtensionContext` o la configuración) deben recibirse por constructor, y en las pruebas se sustituyen por objetos falsos. No importes `vscode` en tiempo de ejecución (solo `import type`).
- No añadas dependencias nuevas.

**Uso de los modelos.**
El modelo Secure Tropos (`context/secure-tropos.puml`) describe las partes interesadas, sus objetivos, dependencias y posibles objetivos maliciosos. Utiliza esta información para comprender qué necesita proteger el sistema y qué amenazas debe evitar.

El DSM (`context/security-dsm.puml`) describe el patrón de seguridad aplicable al dominio, sus parámetros, sus propiedades y las pruebas necesarias para verificar su implementación. Utiliza este conocimiento para diseñar e implementar el módulo.

Implementa la funcionalidad solicitada teniendo en cuenta los requisitos funcionales y los objetivos de seguridad identificados. Genera también las pruebas automatizadas necesarias para verificar las propiedades especificadas en el DSM. Las pruebas deben comprobar el comportamiento esperado y los casos de incumplimiento de las propiedades de seguridad. No te limites a implementar las operaciones funcionales: asegúrate de que las propiedades de seguridad del patrón seleccionado quedan reflejadas en el código y verificadas mediante pruebas.
