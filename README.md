# Tradeos Minecraft by EventsMC

Web para intercambiar archivos (`.zip`, `.jar`, `.json` o cualquier otro) entre 2 o más personas, de forma segura y al mismo tiempo.

## Cómo funciona

1. Una persona escribe su nombre, elige cuántas personas participan (2 a 8) y pulsa **Generar código**.
2. Las demás escriben ese código y pulsan **Entrar**.
3. Cada persona suelta (o elige) su archivo y pulsa **Enviar**. Los demás solo ven el **nombre** y el tamaño del archivo, nunca el contenido.
4. Cuando **todos** han enviado, el intercambio se hace a la vez: cada persona puede descargar los archivos de los demás. Antes de eso puedes cambiar tu archivo con **Cancelar envío**.
5. Tras el intercambio aparece **Pedir devolución**. A los demás les sale **Aceptar devolución** (o Rechazar). Si todos aceptan, cada archivo vuelve a su dueño: ya nadie puede descargar archivos ajenos y cada uno puede volver a bajar el suyo.

## Ejecutar

Requiere Node.js 18 o superior.

```bash
npm install
npm start
```

Abre http://localhost:3000.

Variables opcionales:

- `PORT`: puerto (por defecto `3000`).
- `MAX_FILE_MB`: tamaño máximo por archivo en MB (por defecto `100`).

## Notas

- Los archivos se guardan de forma temporal en la carpeta `uploads/`, que se vacía al reiniciar el servidor. Las salas sin nadie conectado se borran a las 3 horas.
- El servidor comprueba los permisos de cada descarga, así que no se puede bajar un archivo ajeno antes del intercambio ni después de una devolución.
- Necesita un hosting con servidor Node (Render, Railway, un VPS…). No funciona en hostings solo estáticos como GitHub Pages, porque las salas y los archivos viven en el servidor.
