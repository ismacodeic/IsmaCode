# Seguridad

Si descubres una vulnerabilidad, evita publicar detalles explotables, secretos o
datos personales en un issue público. Utiliza el mecanismo privado de aviso de
seguridad de GitHub del repositorio, si está habilitado. Si no está disponible,
abre un issue sin detalles sensibles para solicitar un canal de comunicación
confidencial al equipo mantenedor.

El equipo mantenedor aún no ha establecido compromisos de respuesta ni una lista
formal de versiones compatibles. Esta política se actualizará cuando los defina.

## Servidor multijugador externo

Un juego compilado que usa un `serverUrl` de otro origen pide confirmación antes
de enviar el estado de los jugadores (nombre, posición, puntuación, vidas y
apariencia). Si se rechaza, no inicia la sincronización. La decisión solo dura
mientras está abierta esa página y se limita al origen confirmado. La petición
no incluye el token CSRF local, omite `Referer` y falla si el servidor intenta
redirigirla. Esta confirmación no autentica al servidor ni a quienes se unan a
sus salas: no envíes datos sensibles y no expongas el servidor integrado a redes
no confiables.
