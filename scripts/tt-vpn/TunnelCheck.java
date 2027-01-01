package expo.modules.ttvpn;

import java.io.*;
import java.net.Socket;
import java.util.regex.*;
import javax.net.ssl.*;
import static java.nio.charset.StandardCharsets.US_ASCII;

/** JVM smoke test against a temporary gateway. No device token on argv. */
public class TunnelCheck {
    static String config(String text, String key) {
        Matcher m = Pattern.compile("  " + key + ": '?([a-z0-9-]+)").matcher(text);
        if (!m.find()) throw new AssertionError(key);
        return m.group(1);
    }
    static void expect(boolean ok) { if (!ok) throw new AssertionError(); }
    public static void main(String[] args) throws Exception {
        String code = new BufferedReader(new InputStreamReader(System.in)).readLine();
        for (int i : new int[]{2,3}) {
            String[] fields = code.split(":");
            fields[i] = "0".repeat(64);
            try (Tunnel wrong = new Tunnel(String.join(":", fields), "cn")) {
                wrong.start();
                throw new AssertionError("invalid pin/token accepted");
            } catch (IOException expected) { }
        }
        try (Tunnel moved = new Tunnel(code.replace("127.0.0.1:", "127.0.0.2:"), "")) {
            moved.verify("127.0.0.1");
            String verified = moved.endpoint();
            expect(verified.startsWith("127.0.0.1:"));
            try { moved.verify("127.0.0.2"); throw new AssertionError("unknown gateway accepted"); }
            catch (IOException expected) { expect(moved.endpoint().equals(verified)); }
        }
        try (Tunnel t = new Tunnel(code, "cn, qq.com")) {
            expect(t.isDirect("www.qq.com") && t.isDirect("example.cn"));
            expect(!t.isDirect("fakeqq.com") && !t.isDirect("qq.com.example.org"));
            t.start();
            String cfg = t.config();
            try (Socket s = new Socket("127.0.0.1", Integer.parseInt(config(cfg, "port")))) {
                s.setSoTimeout(25000);
                DataOutputStream out = new DataOutputStream(s.getOutputStream());
                DataInputStream in = new DataInputStream(s.getInputStream());
                out.write(new byte[]{5,1,2}); expect(in.readUnsignedShort() == 0x502);
                String secret = config(cfg,"password");
                out.write(new byte[]{1,2,'t','t',(byte)secret.length()}); out.writeBytes(secret);
                expect(in.readUnsignedShort() == 0x100);
                String host = args.length == 0 ? "example.com" : "api.ipify.org";
                out.write(new byte[]{5,1,0,3,(byte)host.length()}); out.writeBytes(host); out.writeShort(443);
                expect(in.readUnsignedShort() == 0x500); in.readFully(new byte[8]);
                if (args.length == 0) {
                    out.writeBytes("test"); expect(in.readInt() == 0x74657374);
                } else {
                    SSLSocketFactory f = (SSLSocketFactory)SSLSocketFactory.getDefault();
                    try (SSLSocket web = (SSLSocket)f.createSocket(s,host,443,true)) {
                        SSLParameters params = web.getSSLParameters(); params.setEndpointIdentificationAlgorithm("HTTPS");
                        web.setSSLParameters(params);
                        web.getOutputStream().write(("GET / HTTP/1.0\r\nHost: "+host+"\r\nConnection: close\r\n\r\n").getBytes(US_ASCII));
                        String response = new String(web.getInputStream().readAllBytes(),US_ASCII);
                        expect(response.startsWith("HTTP/1.") && response.contains(" 200 "));
                        System.out.println("HTTPS exit: " + response.split("\r\n\r\n",2)[1].trim());
                    }
                }
            }
            expect(t.via.get() == 1 && t.direct.get() == 0);
            System.out.println("pin, token, domain boundaries, SOCKS auth, forwarding OK");
        }
    }
}
