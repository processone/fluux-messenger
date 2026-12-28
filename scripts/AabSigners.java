import java.io.InputStream;
import java.io.OutputStream;
import java.security.CodeSigner;
import java.security.MessageDigest;
import java.security.cert.Certificate;
import java.util.Enumeration;
import java.util.HexFormat;
import java.util.jar.JarEntry;
import java.util.jar.JarFile;

/** Fails unless every payload entry's digest verifies and was signed by exactly the pinned certificate. */
public class AabSigners {
  public static void main(String[] args) throws Exception {
    String pin = args[1].toLowerCase();
    int count = 0;
    try (JarFile jar = new JarFile(args[0], true)) {
      for (Enumeration<JarEntry> entries = jar.entries(); entries.hasMoreElements();) {
        JarEntry entry = entries.nextElement();
        // Reading an entry to its end is what makes the JDK check its digest.
        try (InputStream in = jar.getInputStream(entry)) { in.transferTo(OutputStream.nullOutputStream()); }
        String name = entry.getName();
        if (entry.isDirectory() || name.matches("META-INF/(MANIFEST\\.MF|[^/]+\\.(SF|RSA|DSA|EC)|SIG-[^/]+)")) continue;
        CodeSigner[] signers = entry.getCodeSigners();
        if (signers == null || signers.length != 1) throw new SecurityException("Entry is not signed by exactly one signer: " + name);
        Certificate certificate = signers[0].getSignerCertPath().getCertificates().get(0);
        String digest = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(certificate.getEncoded()));
        if (!digest.equals(pin)) throw new SecurityException("Entry is signed by another certificate: " + name);
        count++;
      }
    }
    if (count == 0) throw new SecurityException("Bundle has no signed payload");
    System.out.println("Verified " + count + " entries signed by the pinned certificate");
  }
}
