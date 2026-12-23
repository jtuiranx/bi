import { useEffect, useMemo, useRef, useState } from "react";
import * as XLSX from "xlsx";
import apiClient from "../../../api/apiClient";
import { useFetchData } from "../../../shared/hooks/useFetchData";
import Selector from "../../../shared/components/ui/Selector";

import Box from "@mui/material/Box";
import Typography from "@mui/material/Typography";
import Button from "@mui/material/Button";
import IconButton from "@mui/material/IconButton";
import Tooltip from "@mui/material/Tooltip";
import LinearProgress from "@mui/material/LinearProgress";
import Skeleton from "@mui/material/Skeleton";
import Chip from "@mui/material/Chip";
import TextField from "@mui/material/TextField";
import Dialog from "@mui/material/Dialog";
import DialogTitle from "@mui/material/DialogTitle";
import DialogContent from "@mui/material/DialogContent";
import DialogActions from "@mui/material/DialogActions";

import UploadFileIcon from "@mui/icons-material/UploadFile";
import InsertDriveFileIcon from "@mui/icons-material/InsertDriveFile";
import CheckCircleOutlineIcon from "@mui/icons-material/CheckCircleOutline";
import ErrorOutlineIcon from "@mui/icons-material/ErrorOutline";
import WarningAmberIcon from "@mui/icons-material/WarningAmber";
import DeleteOutlineIcon from "@mui/icons-material/DeleteOutline";
import SendIcon from "@mui/icons-material/Send";
import RefreshIcon from "@mui/icons-material/Refresh";
import LockOutlinedIcon from "@mui/icons-material/LockOutlined";

// ─────────────────────────────────────────────────────────────────────────────
// Carga de activas: un único archivo por gasera y por mes, con todas sus
// aseguradoras. Se sube TAL CUAL (sin convertir a CSV): los archivos llegan a
// casi un millón de filas y algunos traen los datos en una hoja que no es la
// primera (Surtigas: «BD»), así que convertirlos en el navegador perdería datos
// o bloquearía la pestaña.
//
// Destino en el bucket:
//   activas/{cod gasera}/{YYYY-MM}/ACTIVAS-{cod}-{YYYY-MM}.{xlsx|xls|csv}
// Igual que en los cierres, un archivo ya cargado no se reemplaza.
// ─────────────────────────────────────────────────────────────────────────────

const CARPETA_RAIZ = "activas";
const SLUG = "ACTIVAS";
const EXTENSIONES = ["xlsx", "xls", "csv"];
const EXTENSIONES_EXCEL = ["xlsx", "xls"];
// Límite del servidor: se valida antes de enviar para no subir el archivo solo
// para recibir un 413.
const TAMANO_MAXIMO_MB = 150;

const carpetaDe = (cod: string, periodo: string) => `${CARPETA_RAIZ}/${cod}/${periodo}`;
const nombreDestino = (cod: string, periodo: string, ext: string) =>
  `${SLUG}-${cod}-${periodo}.${ext}`;

// ── Tipos ────────────────────────────────────────────────────────────────────
interface Gasera {
  id: number;
  nombre: string;
  cod: string;
  grupo_empresarial?: string;
}

interface ArchivoEnBucket {
  filename: string;
  size: number;
  lastModified: string;
  // Solo en activas/, tomada de carga_activas. null en cargas anteriores al campo.
  fechaCorte?: string | null;
}

type Estado = "consultando" | "vacio" | "listo" | "subiendo" | "exito" | "error";

interface EstadoGasera {
  estado: Estado;
  archivo: File | null;
  progreso: number;
  mensaje: string;
  hojas: string[];
  enBucket: ArchivoEnBucket | null;
  fechaCorte: string; // "YYYY-MM-DD" o "" si no se ha elegido
}

const VACIO: EstadoGasera = {
  estado: "vacio",
  archivo: null,
  progreso: 0,
  mensaje: "",
  hojas: [],
  enBucket: null,
  fechaCorte: "",
};

// ── Período ──────────────────────────────────────────────────────────────────
const ANIO_INICIAL = 2026;
const HOY = new Date();
const ANIO_FINAL = Math.max(HOY.getFullYear() + 1, ANIO_INICIAL);
const ANIOS = Array.from({ length: ANIO_FINAL - ANIO_INICIAL + 1 }, (_, i) => {
  const anio = String(ANIO_INICIAL + i);
  return { label: anio, value: anio };
});

const MESES = [
  "Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio",
  "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre",
].map((label, i) => ({ label, value: String(i + 1).padStart(2, "0") }));

const ANIO_ACTUAL = String(HOY.getFullYear());
const MES_ACTUAL = String(HOY.getMonth() + 1).padStart(2, "0");

// ── Fecha de corte ───────────────────────────────────────────────────────────
// Día hasta el cual la gasera generó el reporte. Obligatoria, dentro del mes de
// corte elegido y no futura. Cada gasera corta un día distinto: va por tarjeta.
const hoyISO = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

function rangoDelMes(periodo: string): { min: string; max: string } {
  const [anio, mes] = periodo.split("-").map(Number);
  const ultimoDia = new Date(anio, mes, 0).getDate();
  const fin = `${periodo}-${String(ultimoDia).padStart(2, "0")}`;
  const hoy = hoyISO();
  return { min: `${periodo}-01`, max: fin < hoy ? fin : hoy };
}

function errorFechaCorte(fecha: string, periodo: string): string | null {
  if (!fecha) return "Indica la fecha de corte.";
  if (!fecha.startsWith(`${periodo}-`)) {
    const [anio, mes] = periodo.split("-");
    const nombre = `${MESES[Number(mes) - 1].label.toLowerCase()} ${anio}`;
    return `La fecha de corte debe estar dentro del mes de corte seleccionado (${nombre}).`;
  }
  if (fecha > hoyISO()) return "La fecha de corte no puede ser futura.";
  return null;
}

const formatearDia = (fecha: string) => {
  const [a, m, d] = fecha.split("-");
  return `${Number(d)} ${MESES[Number(m) - 1].label.toLowerCase().slice(0, 3)} ${a}`;
};

// ── Helpers ──────────────────────────────────────────────────────────────────
const getExtension = (nombre: string) => nombre.split(".").pop()?.toLowerCase() ?? "";

function formatearPeso(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatearFecha(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  return d.toLocaleString("es-CO", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}


function mensajeError(err: unknown, porDefecto: string): string {
  const e = err as { response?: { status?: number; data?: { detail?: unknown } }; request?: unknown };
  if (e?.response) {
    const { status, data } = e.response;
    if (typeof data?.detail === "string" && status !== 500) return data.detail;
    if (status === 403) return "No tienes permiso para cargar archivos.";
    if (status === 413) return "El archivo supera el tamaño máximo que acepta el servidor.";
    return porDefecto;
  }
  if (e?.request) return "No hay conexión con el servidor.";
  return porDefecto;
}

// ── Componente ───────────────────────────────────────────────────────────────
export default function CargaActivas() {
  const { data: gaseras, loading: cargandoGaseras } = useFetchData<Gasera>("/distribuidora/");

  const [anio, setAnio] = useState(ANIOS.some((a) => a.value === ANIO_ACTUAL) ? ANIO_ACTUAL : "");
  const [mes, setMes] = useState(MES_ACTUAL);
  const periodo = anio && mes ? `${anio}-${mes}` : "";

  const [estados, setEstados] = useState<Record<string, EstadoGasera>>({});
  const [errorConsulta, setErrorConsulta] = useState<string | null>(null);
  const [recarga, setRecarga] = useState(0);
  const [arrastrando, setArrastrando] = useState<string | null>(null);
  const [confirmar, setConfirmar] = useState(false);
  const [resumen, setResumen] = useState<{ ok: number; fallos: number } | null>(null);
  const inputs = useRef<Record<string, HTMLInputElement | null>>({});

  const ordenadas = useMemo(
    () => [...gaseras].sort((a, b) => a.nombre.localeCompare(b.nombre)),
    [gaseras]
  );
  // Agrupadas por grupo empresarial (Promigas, Vanti…).
  const grupos = useMemo(() => {
    const m = new Map<string, Gasera[]>();
    ordenadas.forEach((g) => {
      const k = g.grupo_empresarial || "Otras";
      m.set(k, [...(m.get(k) ?? []), g]);
    });
    return [...m.entries()];
  }, [ordenadas]);

  const est = (cod: string) => estados[cod] ?? VACIO;
  const actualizar = (cod: string, parcial: Partial<EstadoGasera>) =>
    setEstados((prev) => ({ ...prev, [cod]: { ...(prev[cod] ?? VACIO), ...parcial } }));

  const listos = ordenadas.filter((g) => est(g.cod).estado === "listo");
  const sinFechaValida = listos.filter((g) => errorFechaCorte(est(g.cod).fechaCorte, periodo));
  const cargadas = ordenadas.filter((g) => est(g.cod).estado === "exito");
  const subiendo = ordenadas.some((g) => est(g.cod).estado === "subiendo");

  // ── Consulta qué gaseras ya tienen activas del período en el bucket ─────────
  useEffect(() => {
    setResumen(null);
    setErrorConsulta(null);
    if (!periodo || ordenadas.length === 0) {
      setEstados({});
      return;
    }
    const controller = new AbortController();
    setEstados(
      Object.fromEntries(ordenadas.map((g) => [g.cod, { ...VACIO, estado: "consultando" as Estado }]))
    );
    let primerError: string | null = null;
    Promise.all(
      ordenadas.map((g) =>
        apiClient
          .get<ArchivoEnBucket[]>("/archivos/list", {
            params: { folder: carpetaDe(g.cod, periodo) },
            signal: controller.signal,
          })
          .then((res): [string, EstadoGasera] => {
            const match = (Array.isArray(res.data) ? res.data : []).find((f) =>
              f.filename.startsWith(`${SLUG}-`)
            );
            return [g.cod, match ? { ...VACIO, estado: "exito", enBucket: match } : VACIO];
          })
          .catch((err): [string, EstadoGasera] => {
            if (!(err?.name === "CanceledError" || err?.code === "ERR_CANCELED")) {
              primerError ??= mensajeError(err, "No se pudo consultar el bucket.");
            }
            // Sin consulta igual se puede intentar subir.
            return [g.cod, VACIO];
          })
      )
    ).then((resultados) => {
      if (controller.signal.aborted) return;
      setEstados(Object.fromEntries(resultados));
      if (primerError) setErrorConsulta(primerError);
    });
    return () => controller.abort();
  }, [periodo, ordenadas, recarga]);

  // ── Selección de archivo ────────────────────────────────────────────────────
  const elegirArchivo = async (g: Gasera, archivo: File) => {
    setResumen(null);
    const ext = getExtension(archivo.name);
    if (!EXTENSIONES.includes(ext)) {
      actualizar(g.cod, {
        ...VACIO,
        estado: "error",
        mensaje: `Formato no permitido. Usa ${EXTENSIONES.join(", ")}.`,
      });
      return;
    }
    if (archivo.size > TAMANO_MAXIMO_MB * 1024 * 1024) {
      actualizar(g.cod, {
        ...VACIO,
        estado: "error",
        mensaje: `Pesa ${formatearPeso(archivo.size)}; el máximo es ${TAMANO_MAXIMO_MB} MB.`,
      });
      return;
    }
    // Si cambia el archivo, se conserva la fecha de corte ya elegida.
    actualizar(g.cod, { ...VACIO, estado: "listo", archivo, fechaCorte: est(g.cod).fechaCorte });

    if (!EXTENSIONES_EXCEL.includes(ext)) return;
    // Solo los nombres de las hojas, sin leer las celdas: es rápido incluso con
    // archivos de 50 MB y confirma que el Excel se puede abrir.
    try {
      const wb = XLSX.read(await archivo.arrayBuffer(), { type: "array", bookSheets: true });
      setEstados((prev) =>
        prev[g.cod]?.archivo === archivo
          ? { ...prev, [g.cod]: { ...prev[g.cod], hojas: wb.SheetNames } }
          : prev
      );
    } catch {
      setEstados((prev) =>
        prev[g.cod]?.archivo === archivo
          ? {
              ...prev,
              [g.cod]: { ...VACIO, estado: "error", mensaje: "No se pudo abrir el Excel. ¿Está dañado o protegido?" },
            }
          : prev
      );
    }
  };

  const quitar = (cod: string) => actualizar(cod, VACIO);

  // ── Envío (uno a la vez: son archivos grandes) ──────────────────────────────
  const enviar = async () => {
    setConfirmar(false);
    let ok = 0;
    let fallos = 0;
    if (sinFechaValida.length > 0) return;
    for (const g of listos) {
      const { archivo, fechaCorte } = est(g.cod);
      const nombre = nombreDestino(g.cod, periodo, getExtension(archivo!.name));
      const formData = new FormData();
      formData.append("file", new File([archivo!], nombre, { type: archivo!.type }));
      formData.append("folder", carpetaDe(g.cod, periodo));
      formData.append("fecha_corte", fechaCorte);
      formData.append("nombre_original", archivo!.name);
      actualizar(g.cod, { estado: "subiendo", progreso: 0 });
      try {
        await apiClient.post("/archivos/upload", formData, {
          headers: { "Content-Type": "multipart/form-data" },
          onUploadProgress: (e) => {
            if (e.total) actualizar(g.cod, { progreso: Math.round((e.loaded * 100) / e.total) });
          },
        });
        actualizar(g.cod, {
          ...VACIO,
          estado: "exito",
          enBucket: { filename: nombre, size: archivo!.size, lastModified: new Date().toISOString() },
          fechaCorte,
        });
        ok++;
      } catch (err) {
        actualizar(g.cod, {
          estado: "error",
          progreso: 0,
          mensaje: mensajeError(err, "Error al enviar. Intenta de nuevo."),
        });
        fallos++;
      }
    }
    setResumen({ ok, fallos });
  };

  // ── Fecha de corte de una gasera ────────────────────────────────────────────
  // Sin valor inicial: el usuario la toma del archivo o del correo de la gasera.
  const campoFechaCorte = (g: Gasera, e: EstadoGasera) => {
    const { min, max } = rangoDelMes(periodo);
    const error = e.fechaCorte ? errorFechaCorte(e.fechaCorte, periodo) : null;
    const detener = (ev: React.SyntheticEvent) => ev.stopPropagation();
    return (
      <TextField
        type="date"
        size="small"
        label="Fecha de corte"
        required
        fullWidth
        value={e.fechaCorte}
        onChange={(ev) => actualizar(g.cod, { fechaCorte: ev.target.value })}
        onClick={detener}
        onKeyDown={detener}
        onDragOver={detener}
        onDrop={detener}
        error={!!error}
        helperText={
          error ??
          "Día hasta el cual la gasera generó el reporte de activas (suele estar en el nombre o el correo del archivo, p. ej. «corte 21 diciembre»)."
        }
        slotProps={{
          inputLabel: { shrink: true },
          htmlInput: { min, max },
          formHelperText: { sx: { mx: 0, fontSize: "10px", lineHeight: 1.3, textAlign: "left" } },
        }}
        sx={{
          mt: 1.2,
          "& .MuiInputBase-root": { color: "white", fontSize: "12px", bgcolor: "rgba(0,0,0,0.15)" },
          "& .MuiInputLabel-root": { color: "rgba(255,255,255,0.7)", fontSize: "12px" },
          "& .MuiOutlinedInput-notchedOutline": { borderColor: "rgba(255,255,255,0.3)" },
          "& .MuiFormHelperText-root:not(.Mui-error)": { color: "rgba(255,255,255,0.4)" },
          "& input::-webkit-calendar-picker-indicator": { filter: "invert(1)", opacity: 0.6 },
        }}
      />
    );
  };

  // ── Tarjeta de una gasera ───────────────────────────────────────────────────
  const tarjeta = (g: Gasera) => {
    const e = est(g.cod);
    const clickable = !subiendo && (e.estado === "vacio" || e.estado === "listo" || e.estado === "error");
    const dragging = arrastrando === g.cod;
    const color =
      e.estado === "exito" ? "90,226,128" : e.estado === "error" ? "239,68,68" : e.estado === "listo" ? "0,167,47" : "255,255,255";
    const abrir = () => clickable && inputs.current[g.cod]?.click();

    return (
      <Box
        key={g.cod}
        role={clickable ? "button" : undefined}
        tabIndex={clickable ? 0 : -1}
        aria-label={clickable ? `Seleccionar archivo de activas de ${g.nombre}` : undefined}
        onClick={abrir}
        onKeyDown={(ev) => {
          if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            abrir();
          }
        }}
        onDragOver={(ev) => {
          ev.preventDefault();
          if (clickable) setArrastrando(g.cod);
        }}
        onDragLeave={() => setArrastrando(null)}
        onDrop={(ev) => {
          ev.preventDefault();
          setArrastrando(null);
          const f = ev.dataTransfer.files[0];
          if (f && clickable) elegirArchivo(g, f);
        }}
        sx={{
          position: "relative",
          overflow: "hidden",
          minHeight: 168,
          p: "14px 14px 10px",
          borderRadius: 2,
          border: "1.5px solid",
          borderColor: dragging
            ? "rgba(255,255,255,0.45)"
            : `rgba(${color},${e.estado === "vacio" || e.estado === "consultando" ? 0.08 : 0.5})`,
          background: dragging ? "rgba(255,255,255,0.06)" : `rgba(${color},${e.estado === "vacio" || e.estado === "consultando" ? 0.02 : 0.05})`,
          cursor: clickable ? "pointer" : "default",
          transition: "all 0.2s",
          display: "flex",
          flexDirection: "column",
          outline: "none",
          "&:hover, &:focus-visible": clickable
            ? { borderColor: `rgba(${color === "255,255,255" ? "255,255,255" : color},0.7)`, background: `rgba(${color},0.06)` }
            : {},
        }}
      >
        <Box display="flex" alignItems="center" justifyContent="space-between" gap={1}>
          <Typography fontWeight={600} fontSize="14px" noWrap>
            {g.nombre}
          </Typography>
          <Typography variant="caption" sx={{ color: "rgba(255,255,255,0.3)", fontSize: "10px", letterSpacing: "0.5px" }}>
            {g.cod}
          </Typography>
        </Box>

        <Box flex={1} display="flex" flexDirection="column" alignItems="center" justifyContent="center" gap={0.4} py={1} textAlign="center">
          {e.estado === "consultando" ? (
            <>
              <Skeleton variant="circular" width={28} height={28} sx={{ bgcolor: "rgba(255,255,255,0.06)" }} />
              <Skeleton width={90} sx={{ bgcolor: "rgba(255,255,255,0.06)" }} />
            </>
          ) : e.estado === "exito" ? (
            <>
              <CheckCircleOutlineIcon sx={{ fontSize: 30, color: "#5AE280" }} />
              <Typography variant="caption" sx={{ color: "#5AE280", fontWeight: 600 }}>
                Cargado
              </Typography>
              {(e.fechaCorte || e.enBucket?.fechaCorte) && (
                <Typography variant="caption" sx={{ color: "rgba(255,255,255,0.75)" }}>
                  Corte: {formatearDia((e.fechaCorte || e.enBucket?.fechaCorte)!)}
                </Typography>
              )}
              {e.enBucket && (
                <Typography variant="caption" sx={{ color: "rgba(255,255,255,0.4)", fontSize: "10px" }}>
                  {formatearPeso(e.enBucket.size)} · subido {formatearFecha(e.enBucket.lastModified)}
                </Typography>
              )}
              <Box display="flex" alignItems="center" gap={0.4} sx={{ color: "rgba(255,255,255,0.25)", mt: 0.3 }}>
                <LockOutlinedIcon sx={{ fontSize: 11 }} />
                <Typography variant="caption" sx={{ fontSize: "10px" }}>
                  No se puede reemplazar
                </Typography>
              </Box>
            </>
          ) : e.estado === "subiendo" ? (
            <>
              <Typography variant="caption" sx={{ color: "rgba(255,255,255,0.45)" }}>
                Enviando…
              </Typography>
              <Typography sx={{ color: "#5AE280", fontWeight: 700, fontSize: "18px" }}>{e.progreso}%</Typography>
              <Typography variant="caption" sx={{ color: "rgba(255,255,255,0.3)", fontSize: "10px" }}>
                {formatearPeso(e.archivo?.size ?? 0)}
              </Typography>
            </>
          ) : e.estado === "error" ? (
            <>
              <ErrorOutlineIcon sx={{ fontSize: 28, color: "#ef4444" }} />
              <Typography variant="caption" sx={{ color: "rgba(239,68,68,0.9)", px: 0.5, lineHeight: 1.35 }}>
                {e.mensaje}
              </Typography>
              <Typography variant="caption" sx={{ color: "rgba(255,255,255,0.25)", fontSize: "10px" }}>
                {e.archivo ? "Vuelve a enviar o cambia el archivo" : "Clic para elegir otro archivo"}
              </Typography>
            </>
          ) : e.estado === "listo" && e.archivo ? (
            <>
              <InsertDriveFileIcon sx={{ fontSize: 28, color: "#5AE280" }} />
              <Typography
                variant="caption"
                title={e.archivo.name}
                sx={{
                  color: "rgba(255,255,255,0.85)",
                  fontWeight: 500,
                  px: 0.5,
                  wordBreak: "break-word",
                  display: "-webkit-box",
                  WebkitLineClamp: 2,
                  WebkitBoxOrient: "vertical",
                  overflow: "hidden",
                }}
              >
                {e.archivo.name}
              </Typography>
              <Typography variant="caption" sx={{ color: "rgba(255,255,255,0.35)", fontSize: "10px" }}>
                {formatearPeso(e.archivo.size)}
                {e.hojas.length > 1 ? ` · ${e.hojas.length} hojas (se envían todas)` : ""}
              </Typography>
              {campoFechaCorte(g, e)}
            </>
          ) : (
            <>
              <UploadFileIcon sx={{ fontSize: 28, color: "rgba(255,255,255,0.18)" }} />
              <Typography variant="caption" sx={{ color: "rgba(255,255,255,0.35)" }}>
                Clic o arrastra aquí
              </Typography>
              <Typography variant="caption" sx={{ color: "rgba(255,255,255,0.18)", fontSize: "10px" }}>
                {EXTENSIONES.join(" · ")} · máx. {TAMANO_MAXIMO_MB} MB
              </Typography>
            </>
          )}
        </Box>

        {(e.estado === "listo" || (e.estado === "error" && e.archivo)) && !subiendo && (
          <Box
            role="button"
            tabIndex={0}
            onClick={(ev) => {
              ev.stopPropagation();
              quitar(g.cod);
            }}
            onKeyDown={(ev) => {
              if (ev.key === "Enter") {
                ev.stopPropagation();
                quitar(g.cod);
              }
            }}
            sx={{
              display: "flex",
              alignItems: "center",
              gap: 0.4,
              alignSelf: "flex-start",
              color: "rgba(255,255,255,0.25)",
              cursor: "pointer",
              "&:hover": { color: "rgba(239,68,68,0.75)" },
            }}
          >
            <DeleteOutlineIcon sx={{ fontSize: 13 }} />
            <Typography variant="caption" sx={{ fontSize: "10px" }}>
              Quitar
            </Typography>
          </Box>
        )}

        {e.estado === "subiendo" && (
          <LinearProgress
            variant="determinate"
            value={e.progreso}
            sx={{
              position: "absolute",
              left: 0,
              right: 0,
              bottom: 0,
              height: 3,
              bgcolor: "rgba(255,255,255,0.06)",
              "& .MuiLinearProgress-bar": { bgcolor: "#5AE280" },
            }}
          />
        )}

        <input
          ref={(el) => {
            inputs.current[g.cod] = el;
          }}
          type="file"
          hidden
          accept={EXTENSIONES.map((x) => `.${x}`).join(",")}
          onChange={(ev) => {
            const f = ev.target.files?.[0];
            if (f) elegirArchivo(g, f);
            ev.target.value = "";
          }}
        />
      </Box>
    );
  };

  // Los errores de envío conservan el archivo: se pueden reintentar.
  const reintentables = ordenadas.filter((g) => est(g.cod).estado === "error" && est(g.cod).archivo);
  const reintentar = () =>
    reintentables.forEach((g) => actualizar(g.cod, { estado: "listo", mensaje: "" }));

  const nombrePeriodo = periodo
    ? `${MESES.find((m) => m.value === mes)?.label} ${anio}`
    : "";

  // ── Render ──────────────────────────────────────────────────────────────────
  return (
    <Box sx={{ p: { xs: "24px 16px", md: "40px 32px" }, maxWidth: 1180, color: "white" }}>
      <Typography variant="h5" fontWeight={600} mb={0.5}>
        Carga de activas
      </Typography>
      <Typography variant="body2" sx={{ color: "rgba(255,255,255,0.45)", mb: 4 }}>
        Un archivo por gasera con las pólizas activas de todas sus aseguradoras
        a la fecha de corte. Elige el mes de corte del archivo: es el mismo que
        se usará en los cierres. Se envía tal cual, con todas sus hojas.
      </Typography>

      <Box
        mb={3}
        sx={{ display: "grid", gridTemplateColumns: { xs: "1fr 1fr", sm: "160px 200px" }, gap: 2 }}
      >
        <Selector label="Año de corte" options={ANIOS} value={anio} onChange={setAnio} disabled={subiendo} />
        <Selector label="Mes de corte" options={MESES} value={mes} onChange={setMes} disabled={subiendo} />
      </Box>

      {!periodo ? (
        <Typography variant="body2" sx={{ color: "rgba(255,255,255,0.35)" }}>
          Selecciona el año y el mes de corte para ver el estado de cada gasera.
        </Typography>
      ) : (
        <>
          {/* Barra de estado */}
          <Box display="flex" alignItems="center" justifyContent="space-between" gap={1} flexWrap="wrap" mb={2}>
            <Typography variant="body2" sx={{ color: "rgba(255,255,255,0.45)" }}>
              Activas con corte de <span style={{ color: "rgba(255,255,255,0.85)" }}>{nombrePeriodo}</span>
            </Typography>
            <Box display="flex" alignItems="center" gap={1}>
              {!cargandoGaseras && ordenadas.length > 0 && (
                <Chip
                  size="small"
                  label={`${cargadas.length} de ${ordenadas.length} gaseras cargadas`}
                  sx={{
                    fontWeight: 600,
                    fontSize: "11px",
                    bgcolor: cargadas.length === ordenadas.length ? "rgba(0,167,47,0.15)" : "rgba(255,255,255,0.06)",
                    color: cargadas.length === ordenadas.length ? "#5AE280" : "rgba(255,255,255,0.65)",
                  }}
                />
              )}
              <Tooltip title="Volver a consultar el bucket">
                <span>
                  <IconButton
                    size="small"
                    aria-label="Volver a consultar el bucket"
                    onClick={() => setRecarga((n) => n + 1)}
                    disabled={subiendo}
                    sx={{ color: "rgba(255,255,255,0.5)" }}
                  >
                    <RefreshIcon fontSize="small" />
                  </IconButton>
                </span>
              </Tooltip>
            </Box>
          </Box>

          {errorConsulta && (
            <Box
              role="alert"
              sx={{
                display: "flex",
                gap: 1.2,
                alignItems: "flex-start",
                mb: 2,
                p: "12px 14px",
                borderRadius: 2,
                border: "1px solid rgba(245,158,11,0.4)",
                background: "rgba(245,158,11,0.08)",
              }}
            >
              <WarningAmberIcon sx={{ fontSize: 20, color: "#f59e0b" }} />
              <Typography variant="body2" sx={{ color: "rgba(255,255,255,0.8)" }}>
                No se pudo consultar qué gaseras ya están cargadas: {errorConsulta}
              </Typography>
            </Box>
          )}

          {/* Tarjetas por grupo empresarial */}
          {cargandoGaseras ? (
            <Box sx={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(200px, 1fr))", gap: 1.5 }}>
              {Array.from({ length: 6 }, (_, i) => (
                <Skeleton key={i} variant="rounded" height={168} sx={{ bgcolor: "rgba(255,255,255,0.04)" }} />
              ))}
            </Box>
          ) : (
            grupos.map(([grupo, lista]) => (
              <Box key={grupo} mb={2.5}>
                {grupos.length > 1 && (
                  <Typography
                    variant="caption"
                    sx={{ display: "block", mb: 1, color: "rgba(255,255,255,0.35)", fontWeight: 600, letterSpacing: "0.5px", textTransform: "uppercase", fontSize: "10px" }}
                  >
                    {grupo}
                  </Typography>
                )}
                <Box sx={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(200px, 1fr))", gap: 1.5 }}>
                  {lista.map(tarjeta)}
                </Box>
              </Box>
            ))
          )}

          {/* Pie: envío */}
          <Box display="flex" alignItems="center" justifyContent="space-between" gap={2} flexWrap="wrap" mt={1}>
            <Typography variant="caption" sx={{ color: resumen?.fallos ? "#ef4444" : resumen ? "#5AE280" : "rgba(255,255,255,0.3)" }}>
              {subiendo
                ? "Enviando… no cierres esta pestaña."
                : resumen
                ? resumen.fallos
                  ? `${resumen.ok} enviado${resumen.ok !== 1 ? "s" : ""}, ${resumen.fallos} con error. Revisa las tarjetas en rojo.`
                  : `${resumen.ok} archivo${resumen.ok !== 1 ? "s" : ""} enviado${resumen.ok !== 1 ? "s" : ""} al bucket.`
                : listos.length === 0
                ? "Suelta el archivo de activas en la tarjeta de cada gasera."
                : sinFechaValida.length > 0
                ? `Indica una fecha de corte válida para ${sinFechaValida.map((g) => g.nombre).join(", ")}.`
                : ""}
            </Typography>
            <Box display="flex" gap={1}>
              {reintentables.length > 0 && !subiendo && (
                <Button color="inherit" startIcon={<RefreshIcon />} onClick={reintentar} sx={{ textTransform: "none" }}>
                  Reintentar {reintentables.length}
                </Button>
              )}
              <Button
                variant="contained"
                startIcon={<SendIcon />}
                disabled={listos.length === 0 || sinFechaValida.length > 0 || subiendo}
                onClick={() => setConfirmar(true)}
                sx={{
                  backgroundColor: "#00a72f",
                  textTransform: "none",
                  fontWeight: 600,
                  px: 3,
                  "&:hover": { backgroundColor: "#008f27" },
                  "&.Mui-disabled": { backgroundColor: "rgba(0,167,47,0.15)", color: "rgba(255,255,255,0.25)" },
                }}
              >
                {listos.length > 0 ? `Enviar ${listos.length} archivo${listos.length > 1 ? "s" : ""}` : "Enviar archivos"}
              </Button>
            </Box>
          </Box>
        </>
      )}

      {/* Confirmación */}
      <Dialog
        open={confirmar}
        onClose={() => setConfirmar(false)}
        fullWidth
        maxWidth="sm"
        slotProps={{ paper: { sx: { bgcolor: "#1b1f24", color: "white", backgroundImage: "none", borderRadius: 2 } } }}
      >
        <DialogTitle sx={{ fontWeight: 600 }}>Enviar activas con corte de {nombrePeriodo}</DialogTitle>
        <DialogContent>
          <Typography variant="body2" sx={{ color: "rgba(255,255,255,0.6)", mb: 2 }}>
            Una vez enviados, estos archivos no se pueden reemplazar desde aquí y se
            usarán en los cierres de {nombrePeriodo}.
          </Typography>
          <Box display="flex" flexDirection="column" gap={1.2}>
            {listos.map((g) => {
              const e = est(g.cod);
              return (
                <Box key={g.cod} sx={{ p: 1.5, borderRadius: 1.5, bgcolor: "rgba(255,255,255,0.04)", border: "1px solid rgba(255,255,255,0.07)" }}>
                  <Box display="flex" justifyContent="space-between" gap={1}>
                    <Typography variant="body2" fontWeight={600}>
                      {g.nombre}
                    </Typography>
                    <Typography variant="caption" sx={{ color: "rgba(255,255,255,0.45)" }}>
                      {formatearPeso(e.archivo!.size)}
                    </Typography>
                  </Box>
                  <Typography variant="caption" sx={{ display: "block", color: "rgba(255,255,255,0.6)", wordBreak: "break-word" }}>
                    {e.archivo!.name}
                  </Typography>
                  <Typography variant="caption" sx={{ display: "block", color: "rgba(255,255,255,0.3)", fontSize: "10px", wordBreak: "break-all" }}>
                    → {carpetaDe(g.cod, periodo)}/{nombreDestino(g.cod, periodo, getExtension(e.archivo!.name))}
                  </Typography>
                  <Typography variant="caption" sx={{ display: "block", color: "#5AE280", mt: 0.3 }}>
                    Fecha de corte: {formatearDia(e.fechaCorte)}
                  </Typography>
                </Box>
              );
            })}
          </Box>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2.5, gap: 1 }}>
          <Button color="inherit" onClick={() => setConfirmar(false)} sx={{ textTransform: "none" }}>
            Cancelar
          </Button>
          <Button
            variant="contained"
            startIcon={<SendIcon />}
            onClick={enviar}
            sx={{ backgroundColor: "#00a72f", textTransform: "none", fontWeight: 600, "&:hover": { backgroundColor: "#008f27" } }}
          >
            Enviar
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
}
