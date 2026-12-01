// ═══════════════════════════════════════════════════════════════════════════
// OleDropProbe — 原生 OLE 拖放探针（v2，直接实现 IDropTarget）
//
// 为什么需要它：
//   Chromium 把 OLE 拖放映射成 DataTransfer 时，只认少数几个标准格式
//   （CF_UNICODETEXT → text/plain、CF_HTML → text/html、CF_HDROP → Files、
//   CF_RTF → text/rtf、PNG → image/png）。**私有 OLE 格式一律不暴露**。
//
//   于是「协作」这类只提供私有格式的 app，在浏览器里拖进来得到的是
//   `types: []` —— 一个 item 都没有，DOM 层无论怎么写都拿不到内容。
//
// v2 为什么重写：
//   v1 用 WinForms 的 `DragEventArgs.Data`，那是个**托管包装**（.NET 的
//   DataObject），原始的 FORMATETC 表在包装这一步就丢了 —— 于是出现
//   「GetFormats() 列出 3 个格式，EnumFormatEtc 却枚举到 0 个」的自相矛盾。
//   一个会静默报「0 个格式」的诊断工具比没有更糟。
//
//   v2 直接 `RegisterDragDrop` 实现原生 IDropTarget，Drop 拿到的就是最原始的
//   IDataObject，FORMATETC 的 cfFormat / tymed / aspect / lindex 一个不少，
//   内容通过 GetData + STGMEDIUM 直接读字节。
//
// 编译（无需 .NET SDK，Windows 自带 csc 即可）：
//   pwsh -File build.ps1
//
// 注意：本文件按 C# 5 语法写（csc 4.0.30319 只到 C# 5），
//       不要用字符串插值 / ?. / nameof。
// ═══════════════════════════════════════════════════════════════════════════

using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;
using System.Windows.Forms;

// System.Windows.Forms 与 ComTypes 都有 IDataObject：显式消歧义。
using ComDataObject = System.Runtime.InteropServices.ComTypes.IDataObject;

namespace OleDropProbe
{
    // ── 原生 OLE 接口 ────────────────────────────────────────────────────
    [StructLayout(LayoutKind.Sequential)]
    public struct POINTL
    {
        public int x;
        public int y;
    }

    [ComImport]
    [Guid("00000122-0000-0000-C000-000000000046")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IDropTarget
    {
        [PreserveSig]
        int DragEnter([MarshalAs(UnmanagedType.Interface)] ComDataObject dataObject, uint keyState, POINTL point, ref uint effect);

        [PreserveSig]
        int DragOver(uint keyState, POINTL point, ref uint effect);

        [PreserveSig]
        int DragLeave();

        [PreserveSig]
        int Drop([MarshalAs(UnmanagedType.Interface)] ComDataObject dataObject, uint keyState, POINTL point, ref uint effect);
    }

    [ComImport]
    [Guid("00000121-0000-0000-C000-000000000046")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IDropSource
    {
        [PreserveSig]
        int QueryContinueDrag(int escapePressed, uint keyState);

        [PreserveSig]
        int GiveFeedback(uint effect);
    }

    internal static class Native
    {
        public const int PreviewChars = 2000;
        public const int HexBytes = 64;

        public const uint DROPEFFECT_COPY = 1;
        public const uint DROPEFFECT_MOVE = 2;

        public const int DATADIR_GET = 1;

        public const int TYMED_HGLOBAL = 1;
        public const int TYMED_FILE = 2;
        public const int TYMED_ISTREAM = 4;
        public const int TYMED_ISTORAGE = 8;
        public const int TYMED_GDI = 16;
        public const int TYMED_MFPICT = 32;
        public const int TYMED_ENHMF = 64;

        [DllImport("ole32.dll")]
        public static extern int RegisterDragDrop(IntPtr hwnd, IDropTarget dropTarget);

        [DllImport("ole32.dll")]
        public static extern int RevokeDragDrop(IntPtr hwnd);

        [DllImport("ole32.dll")]
        public static extern int OleInitialize(IntPtr reserved);

        [DllImport("ole32.dll")]
        public static extern void OleUninitialize();

        [DllImport("ole32.dll")]
        public static extern void ReleaseStgMedium(ref STGMEDIUM medium);

        [DllImport("kernel32.dll")]
        public static extern IntPtr GlobalLock(IntPtr handle);

        [DllImport("kernel32.dll")]
        public static extern bool GlobalUnlock(IntPtr handle);

        [DllImport("kernel32.dll")]
        public static extern UIntPtr GlobalSize(IntPtr handle);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetClipboardFormatName(int format, StringBuilder name, int capacity);

        public static string TymedName(uint tymed)
        {
            switch (tymed)
            {
                case TYMED_HGLOBAL: return "TYMED_HGLOBAL";
                case TYMED_FILE: return "TYMED_FILE";
                case TYMED_ISTREAM: return "TYMED_ISTREAM";
                case TYMED_ISTORAGE: return "TYMED_ISTORAGE";
                case TYMED_GDI: return "TYMED_GDI";
                case TYMED_MFPICT: return "TYMED_MFPICT";
                case TYMED_ENHMF: return "TYMED_ENHMF";
                default: return "未知(" + tymed + ")";
            }
        }

        public static string FormatName(int cf)
        {
            switch (cf)
            {
                case 1: return "CF_TEXT";
                case 2: return "CF_BITMAP";
                case 3: return "CF_METAFILEPICT";
                case 8: return "CF_DIB";
                case 13: return "CF_UNICODETEXT";
                case 15: return "CF_HDROP";
                case 16: return "CF_LOCALE";
                case 17: return "CF_DIBV5";
                case 0x0080: return "CF_HTML";
                case 0x0081: return "CF_RTF";
            }

            var buffer = new StringBuilder(256);
            int length;
            try
            {
                length = GetClipboardFormatName(cf, buffer, buffer.Capacity);
            }
            catch
            {
                return "(GetClipboardFormatName 失败)";
            }
            return length > 0 ? buffer.ToString(0, length) : "(未注册的私有格式)";
        }
    }

    internal static class Program
    {
        [STAThread]
        private static void Main()
        {
            // 不用 WinForms 的 AllowDrop（它会自己注册一个 drop target 并包装数据对象），
            // 这里手动 OleInitialize + RegisterDragDrop，拿最原始的 IDataObject。
            Native.OleInitialize(IntPtr.Zero);
            try
            {
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new ProbeForm());
            }
            finally
            {
                Native.OleUninitialize();
            }
        }
    }

    public sealed class ProbeForm : Form
    {
        private readonly TextBox _log;
        private readonly Label _hint;
        private readonly DropTarget _target;
        private int _dropCount;

        public ProbeForm()
        {
            Text = "OLE 拖放探针 v2 — 把「协作」的内容拖进这个窗口";
            Width = 1000;
            Height = 700;
            MinimumSize = new Size(680, 440);
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.FromArgb(250, 250, 252);

            _hint = new Label();
            _hint.Dock = DockStyle.Top;
            _hint.Height = 64;
            _hint.TextAlign = ContentAlignment.MiddleCenter;
            _hint.Font = new Font("Microsoft YaHei UI", 11f, FontStyle.Bold);
            _hint.BackColor = Color.FromArgb(255, 247, 230);
            _hint.ForeColor = Color.FromArgb(120, 72, 0);
            _hint.Text = "把「协作」里的内容拖进这个窗口\r\n（原生 IDropTarget，枚举全部 FORMATETC，浏览器看不到的私有格式在这里能看到）";

            var bar = new FlowLayoutPanel();
            bar.Dock = DockStyle.Bottom;
            bar.Height = 48;
            bar.Padding = new Padding(8, 7, 8, 7);
            bar.WrapContents = false;
            bar.Controls.Add(MakeButton("复制报告", delegate { CopyReport(); }));
            bar.Controls.Add(MakeButton("另存为…", delegate { SaveReport(); }));
            bar.Controls.Add(MakeButton("清空", delegate
            {
                _dropCount = 0;
                _log.Text = "";
            }));

            _log = new TextBox();
            _log.Multiline = true;
            _log.ReadOnly = true;
            _log.ScrollBars = ScrollBars.Both;
            _log.WordWrap = false;
            _log.Dock = DockStyle.Fill;
            _log.Font = new Font("Consolas", 9f);
            _log.BackColor = Color.White;

            Controls.Add(_log);
            Controls.Add(bar);
            Controls.Add(_hint);

            _target = new DropTarget(this);
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            var hr = Native.RegisterDragDrop(Handle, _target);
            if (hr != 0)
            {
                _hint.BackColor = Color.FromArgb(255, 228, 228);
                _hint.Text = "RegisterDragDrop 失败：0x" + hr.ToString("X8") + "\r\n（拖放不会生效）";
            }
        }

        protected override void OnHandleDestroyed(EventArgs e)
        {
            try
            {
                Native.RevokeDragDrop(Handle);
            }
            catch
            {
                // 窗口销毁时撤销失败无所谓
            }
            base.OnHandleDestroyed(e);
        }

        private static Button MakeButton(string text, EventHandler onClick)
        {
            var button = new Button();
            button.Text = text;
            button.AutoSize = true;
            button.Height = 30;
            button.Margin = new Padding(0, 0, 8, 0);
            button.Click += onClick;
            return button;
        }

        internal void ShowHint(string text)
        {
            _hint.Text = text;
        }

        internal void Report(string text)
        {
            _dropCount++;
            _log.AppendText(text);
            _log.AppendText(Environment.NewLine);
            _log.SelectionStart = _log.TextLength;
            _log.ScrollToCaret();
        }

        internal int DropCount { get { return _dropCount; } }

        private void CopyReport()
        {
            if (_log.TextLength == 0) return;
            try
            {
                Clipboard.SetText(_log.Text);
                _hint.Text = "报告已复制到剪贴板";
            }
            catch (Exception ex)
            {
                _hint.Text = "复制失败：" + ex.Message;
            }
        }

        private void SaveReport()
        {
            if (_log.TextLength == 0) return;
            using (var dialog = new SaveFileDialog())
            {
                dialog.Filter = "文本文件 (*.txt)|*.txt|所有文件 (*.*)|*.*";
                dialog.FileName = "ole-drop-probe-" + DateTime.Now.ToString("yyyyMMdd-HHmmss") + ".txt";
                if (dialog.ShowDialog(this) != DialogResult.OK) return;
                try
                {
                    File.WriteAllText(dialog.FileName, _log.Text, Encoding.UTF8);
                    _hint.Text = "已保存：" + dialog.FileName;
                }
                catch (Exception ex)
                {
                    _hint.Text = "保存失败：" + ex.Message;
                }
            }
        }
    }

    /// <summary>原生 IDropTarget：Drop 拿到的是最原始的 IDataObject。</summary>
    public sealed class DropTarget : IDropTarget
    {
        private readonly ProbeForm _form;

        public DropTarget(ProbeForm form)
        {
            _form = form;
        }

        public int DragEnter(ComDataObject dataObject, uint keyState, POINTL point, ref uint effect)
        {
            effect = Native.DROPEFFECT_COPY;
            var count = SafeFormatCount(dataObject);
            _form.ShowHint("检测到拖放 —— 共 " + count + " 个 OLE 格式，松手即抓取");
            return 0; // S_OK
        }

        public int DragOver(uint keyState, POINTL point, ref uint effect)
        {
            effect = Native.DROPEFFECT_COPY;
            return 0;
        }

        public int DragLeave()
        {
            return 0;
        }

        public int Drop(ComDataObject dataObject, uint keyState, POINTL point, ref uint effect)
        {
            effect = Native.DROPEFFECT_COPY;
            _form.ShowHint("已抓取 " + (_form.DropCount + 1) + " 次 —— 可以继续拖，报告会累加");

            var report = new StringBuilder();
            report.AppendLine("══════════════════════════════════════════════════════════════");
            report.AppendLine("  OLE 拖放探针报告 #" + (_form.DropCount + 1) + "（原生 IDropTarget）");
            report.AppendLine("  时间：" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff"));
            report.AppendLine("  落点：(" + point.x + ", " + point.y + ")   keyState=0x" + keyState.ToString("X8"));
            report.AppendLine("══════════════════════════════════════════════════════════════");
            report.AppendLine();

            if (dataObject == null)
            {
                report.AppendLine("（IDataObject 为 null —— 这个来源根本没提供数据对象）");
                _form.Report(report.ToString());
                return 0;
            }

            var formats = new List<FORMATETC>();
            try
            {
                CollectFormats(dataObject, formats);
            }
            catch (Exception ex)
            {
                report.AppendLine("EnumFormatEtc 抛错：" + ex.GetType().Name + ": " + ex.Message);
            }

            report.AppendLine("── 1. FORMATETC 全表（共 " + formats.Count + " 个）────────────────────────");
            if (formats.Count == 0)
            {
                report.AppendLine("  （枚举到 0 个 —— 这个来源没有提供任何格式）");
            }
            else
            {
                for (var i = 0; i < formats.Count; i++)
                {
                    var format = formats[i];
                    report.AppendLine(string.Format(
                        "  [{0}] cfFormat={1,-6} {2}",
                        i, format.cfFormat, Native.FormatName(format.cfFormat)));
                    report.AppendLine(string.Format(
                        "        tymed={0} ({1})  aspect={2}  lindex={3}",
                        (uint)format.tymed, Native.TymedName((uint)format.tymed), format.dwAspect, format.lindex));
                }
            }
            report.AppendLine();

            report.AppendLine("── 2. 各格式内容 ─────────────────────────────────────────────");
            if (formats.Count == 0)
            {
                report.AppendLine("  （无）");
            }
            else
            {
                for (var i = 0; i < formats.Count; i++)
                {
                    report.AppendLine();
                    report.AppendLine("  ▸ [" + i + "] " + Native.FormatName(formats[i].cfFormat));
                    try
                    {
                        DumpMedium(report, dataObject, formats[i]);
                    }
                    catch (Exception ex)
                    {
                        report.AppendLine("      读取抛错：" + ex.GetType().Name + ": " + ex.Message);
                    }
                }
            }

            _form.Report(report.ToString());
            return 0;
        }

        private static int SafeFormatCount(ComDataObject dataObject)
        {
            try
            {
                var formats = new List<FORMATETC>();
                CollectFormats(dataObject, formats);
                return formats.Count;
            }
            catch
            {
                return -1;
            }
        }

        private static void CollectFormats(ComDataObject dataObject, List<FORMATETC> sink)
        {
            var enumerator = dataObject.EnumFormatEtc((DATADIR)Native.DATADIR_GET);
            if (enumerator == null) return;

            var buffer = new FORMATETC[1];
            var fetched = new int[1];
            // IEnumFORMATETC.Next 返回 HRESULT：S_OK = 0，S_FALSE = 1。
            // 写成 == 1 会一次都进不去（v2 首版的 bug）。
            while (enumerator.Next(1, buffer, fetched) == 0)
            {
                sink.Add(buffer[0]);
            }
        }

        private static void DumpMedium(StringBuilder report, ComDataObject dataObject, FORMATETC format)
        {
            var probe = format;
            var medium = new STGMEDIUM();
            // .NET 的 ComTypes.IDataObject.GetData 返回 void（HRESULT 被吞成异常）
            dataObject.GetData(ref probe, out medium);

            try
            {
                report.AppendLine("      tymed=" + Native.TymedName((uint)medium.tymed));

                if ((uint)medium.tymed == Native.TYMED_HGLOBAL)
                {
                    DumpHGlobal(report, medium.unionmember);
                    return;
                }

                if ((uint)medium.tymed == Native.TYMED_ISTREAM)
                {
                    DumpStream(report, medium.unionmember);
                    return;
                }

                if ((uint)medium.tymed == Native.TYMED_ISTORAGE)
                {
                    report.AppendLine("      （IStorage，未展开）");
                    return;
                }

                report.AppendLine("      （tymed " + (uint)medium.tymed + " 未展开，unionmember=0x" + medium.unionmember.ToInt64().ToString("X") + "）");
            }
            finally
            {
                Native.ReleaseStgMedium(ref medium);
            }
        }

        private static void DumpHGlobal(StringBuilder report, IntPtr handle)
        {
            if (handle == IntPtr.Zero)
            {
                report.AppendLine("      HGLOBAL 为 null");
                return;
            }

            var size = (long)Native.GlobalSize(handle);
            var pointer = Native.GlobalLock(handle);
            if (pointer == IntPtr.Zero)
            {
                report.AppendLine("      GlobalLock 失败，size=" + size);
                return;
            }

            try
            {
                var length = (int)Math.Min(size, 1 << 20); // 最多读 1MB 做预览
                var bytes = new byte[length];
                Marshal.Copy(pointer, bytes, 0, length);

                report.AppendLine("      HGLOBAL size=" + size + " 字节");
                report.AppendLine("      十六进制：" + HexPreview(bytes));
                var text = TryDecodeText(bytes, size);
                if (text != null) report.AppendLine("      文本预览：" + Preview(text));
            }
            finally
            {
                Native.GlobalUnlock(handle);
            }
        }

        private static void DumpStream(StringBuilder report, IntPtr unknown)
        {
            if (unknown == IntPtr.Zero)
            {
                report.AppendLine("      IStream 为 null");
                return;
            }

            object raw = null;
            try
            {
                raw = Marshal.GetObjectForIUnknown(unknown);
                var stream = raw as IStream;
                if (stream == null)
                {
                    report.AppendLine("      （不是 IStream：" + raw.GetType().FullName + "）");
                    return;
                }

                var bytes = ReadStream(stream, 1 << 20);
                report.AppendLine("      IStream 读到 " + bytes.Length + " 字节");
                report.AppendLine("      十六进制：" + HexPreview(bytes));
                var text = TryDecodeText(bytes, bytes.Length);
                if (text != null) report.AppendLine("      文本预览：" + Preview(text));
            }
            finally
            {
                if (raw != null && Marshal.IsComObject(raw)) Marshal.ReleaseComObject(raw);
            }
        }

        private static byte[] ReadStream(IStream stream, int limit)
        {
            using (var memory = new MemoryStream())
            {
                var chunk = new byte[8192];
                var buffer = new byte[8192];
                while (memory.Length < limit)
                {
                    IntPtr readPtr = Marshal.AllocHGlobal(4);
                    try
                    {
                        stream.Read(chunk, chunk.Length, readPtr);
                        var count = Marshal.ReadInt32(readPtr);
                        if (count <= 0) break;
                        memory.Write(chunk, 0, count);
                    }
                    finally
                    {
                        Marshal.FreeHGlobal(readPtr);
                    }
                }
                return memory.ToArray();
            }
        }

        private static string TryDecodeText(byte[] bytes, long declaredSize)
        {
            if (bytes == null || bytes.Length == 0) return null;

            // 纯 ASCII 可打印 + 常见空白 → 当文本看
            var printable = 0;
            var sample = Math.Min(bytes.Length, 4096);
            for (var i = 0; i < sample; i++)
            {
                var b = bytes[i];
                if ((b >= 0x20 && b < 0x7F) || b == 0x09 || b == 0x0A || b == 0x0D) printable++;
            }
            if (sample > 0 && printable * 10 >= sample * 9)
            {
                return Encoding.UTF8.GetString(bytes, 0, Math.Min(bytes.Length, Native.PreviewChars));
            }

            // UTF-16LE 探测（偶数长度、大量 0x00 高位）
            if (bytes.Length >= 4 && bytes.Length % 2 == 0)
            {
                var zeroHigh = 0;
                var pairs = Math.Min(bytes.Length / 2, 2048);
                for (var i = 0; i < pairs; i++)
                {
                    if (bytes[i * 2 + 1] == 0) zeroHigh++;
                }
                if (pairs > 0 && zeroHigh * 10 >= pairs * 6)
                {
                    return Encoding.Unicode.GetString(bytes, 0, Math.Min(bytes.Length, Native.PreviewChars * 2));
                }
            }

            return null;
        }

        private static string Preview(string text)
        {
            if (text == null) return "";
            var flat = text.Replace("\r\n", "\\n").Replace("\r", "\\n").Replace("\n", "\\n").Replace("\t", "\\t");
            if (flat.Length <= Native.PreviewChars) return flat;
            return flat.Substring(0, Native.PreviewChars) + "…（共 " + flat.Length + " 字符）";
        }

        private static string HexPreview(byte[] bytes)
        {
            if (bytes == null || bytes.Length == 0) return "（空）";
            var count = Math.Min(bytes.Length, Native.HexBytes);
            var sb = new StringBuilder(count * 3);
            for (var i = 0; i < count; i++)
            {
                if (i > 0) sb.Append(' ');
                sb.Append(bytes[i].ToString("X2"));
            }
            if (bytes.Length > count) sb.Append(" …（共 " + bytes.Length + " 字节）");
            return sb.ToString();
        }
    }
}

