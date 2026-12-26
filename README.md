# Tradeos Minecraft by EventsMC

Web para intercambiar archivos (`.zip`, `.jar`, `.json` o cualquier otro) entre 2 o más personas al mismo tiempo.

Funciona entera en **GitHub Pages**, sin servidor propio: los archivos viajan directo de navegador a navegador (P2P con WebRTC, usando [PeerJS](https://peerjs.com/) y su servidor de enlace gratuito). No se guarda ningún archivo en ningún servidor.

## Cómo funciona

1. Una persona escribe su nombre, elige cuántas personas participan (2 a 8) y pulsa **Generar código**. Esa persona es el anfitrión.
2. Las demás escriben el código y pulsan **Entrar**.
3. Cada persona suelta (o elige) su archivo y pulsa **Enviar**. Los demás solo ven el **nombre** y el tamaño del archivo; el contenido no sale de tu navegador hasta el intercambio.
4. Una vez enviado, **no se puede cancelar ni cambiar** el archivo.
5. Cuando la sala está llena y **todos** han enviado, los archivos se intercambian a la vez y cada persona puede descargar los de los demás: con el botón grande **Descargar todo** (un `.zip` con todos los archivos recibidos, sin el tuyo) o uno por uno.
6. Tras el intercambio aparece **Pedir devolución**. A los demás les sale **Aceptar devolución** (o Rechazar). Si todos aceptan, cada archivo vuelve a su dueño: los archivos ajenos se borran de cada navegador y cada uno puede volver a descargar el suyo.

## Chat de la sala

Cada sala tiene su propio chat: mensajes con nombre y hora, emojis rápidos, aviso de "escribiendo…", avisos automáticos (quién entra, quién envía, intercambio, devoluciones) y contador de mensajes sin leer en el móvil. Quien entra tarde ve los últimos 50 mensajes. El anfitrión puede expulsar a alguien antes del intercambio. Los mensajes no se guardan: desaparecen al cerrar la sala.

## Extras

- **Invitar**: enlace con el código ya puesto, código QR y botón de compartir del móvil.
- **Seguridad**: huella SHA-256 de cada archivo recibido, botón para buscarla en VirusTotal (no se sube el archivo) y aviso si llega un ejecutable (.jar, .exe…).
- **Varios archivos o una carpeta**: se empaquetan solos en un .zip.
- **Sonidos y avisos del navegador** (se activan/desactivan en la sala).
- **Sala bloqueada y contraseña opcional** (solo el anfitrión).
- **Historial local** de tus tradeos (solo en tu navegador, solo nombres).
- **Reacciones y @menciones** en el chat.
- **Idiomas**: español, inglés y portugués.
- **Ficha del mod**: al recibir un `.jar` se muestra el nombre real del mod, versión, cargador (Fabric, Quilt, Forge, NeoForge, plugins de Bukkit/Paper) y versión de Minecraft. Avisa si el `.jar` es un programa ejecutable en vez de un mod.
- **Contenido de los .zip**: lista de archivos y carpetas de un `.zip` o `.mrpack` recibido, marcando ejecutables escondidos. Todo se analiza en tu navegador.
- **Tradeo dirigido** (3 o más personas): cada uno elige a quién le llega su archivo.
- **Velocidad y tiempo restante** durante la transferencia.

## Importante

- Nadie debe cerrar la pestaña durante el tradeo. Si el anfitrión cierra la suya antes del intercambio, la sala se cierra.
- La devolución borra los archivos ajenos de la página, pero no puede borrar una copia que alguien ya haya descargado a su ordenador.

## Probar en local

Sirve la carpeta con cualquier servidor estático, por ejemplo:

```bash
python3 -m http.server 8080
```

y abre http://localhost:8080.

## Créditos

- Letras [Inter](https://rsms.me/inter/) y [Space Grotesk](https://github.com/floriankarsten/space-grotesk), con licencia SIL Open Font License, incluidas en `fonts/`.
- [PeerJS](https://peerjs.com/) (licencia MIT), incluido en `vendor/`.
- [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) (licencia MIT), incluido en `vendor/`.
