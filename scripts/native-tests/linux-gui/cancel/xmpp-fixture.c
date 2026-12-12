#include <openssl/ssl.h>
#include <openssl/err.h>
#include <arpa/inet.h>
#include <sys/socket.h>
#include <unistd.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <signal.h>
#include <sys/time.h>

static int observe_auth;

static void output(SSL *ssl, const char *text) {
  size_t left = strlen(text);
  while (left) {
    int n = SSL_write(ssl, text, (int)left);
    if (n <= 0) return;
    text += n; left -= n;
  }
}
static void attribute(const char *text, const char *key, char *out, size_t size) {
  out[0] = 0;
  char pattern[64]; snprintf(pattern, sizeof(pattern), "%s=", key);
  const char *value = strstr(text, pattern);
  if (!value) return;
  value += strlen(pattern);
  char quote = *value++;
  if (quote != '\'' && quote != '"') return;
  const char *end = strchr(value, quote);
  if (!end || (size_t)(end-value) >= size) return;
  memcpy(out, value, end-value); out[end-value] = 0;
}
static volatile sig_atomic_t active_fd = -1;
static volatile sig_atomic_t hold_handshake = 0;
static void toggle_handshake(int signal_number) {
  (void)signal_number;
  hold_handshake = !hold_handshake;
  const char *event = hold_handshake ? "{\"event\":\"hold-on\"}\n" : "{\"event\":\"hold-off\"}\n";
  if (write(STDOUT_FILENO,event,strlen(event)) < 0) _exit(3);
}
static void drop_connection(int signal_number) {
  (void)signal_number;
  if (active_fd >= 0) shutdown(active_fd, SHUT_RDWR);
}
static void session(SSL *ssl, const char *domain) {
  char buffer[65536]; size_t used = 0; int authenticated = 0;
  for (;;) {
    int got = SSL_read(ssl, buffer+used, sizeof(buffer)-used-1);
    if (got <= 0) return;
    used += got; buffer[used] = 0;
    for (;;) {
      char *start = strchr(buffer, '<');
      if (!start) { used=0; break; }
      if (start != buffer) { used -= start-buffer; memmove(buffer,start,used+1); }
      char *end = NULL;
      if (!strncmp(buffer,"<stream:stream",14)) end = strchr(buffer,'>');
      else if (!strncmp(buffer,"<?xml",5)) end = strstr(buffer,"?>") ? strstr(buffer,"?>")+1 : NULL;
      else if (!strncmp(buffer,"</stream:stream",15)) return;
      else {
        char *tagend = strchr(buffer,'>');
        if (!tagend) break;
        if (tagend > buffer && tagend[-1]=='/') end=tagend;
        else {
          char tag[32]; size_t len=0;
          while (buffer[1+len] && buffer[1+len]!=' ' && buffer[1+len]!='>' && len<sizeof(tag)-1) { tag[len]=buffer[1+len]; len++; }
          tag[len]=0;
          char closing[40]; snprintf(closing,sizeof(closing),"</%s>",tag);
          char *close=strstr(tagend+1,closing);
          if (close) end=close+strlen(closing)-1;
        }
      }
      if (!end) break;
      size_t size=end-buffer+1; char saved=buffer[size]; buffer[size]=0;
      if (!strncmp(buffer,"<stream:stream",14)) {
        char header[1024];
        snprintf(header,sizeof(header),"<stream:stream xmlns='jabber:client' xmlns:stream='http://etherx.jabber.org/streams' from='%s' id='fixture-stream' version='1.0'>",domain);
        output(ssl,header);
        output(ssl, authenticated ? "<stream:features><bind xmlns='urn:ietf:params:xml:ns:xmpp-bind'/></stream:features>" : "<stream:features><mechanisms xmlns='urn:ietf:params:xml:ns:xmpp-sasl'><mechanism>PLAIN</mechanism></mechanisms></stream:features>");
      } else if (!strncmp(buffer,"<auth ",6)) {
        if (observe_auth) puts("{\"event\":\"sasl-auth\"}");
        unsigned char decoded[64];
        const unsigned char expected[] = "\0alex\0fixture-password";
        const char *body = strchr(buffer, '>') + 1;
        const char *tail = strstr(body, "</auth>");
        size_t encoded = tail ? (size_t)(tail - body) : 0;
        int length = -1;
        if (encoded > 0 && encoded % 4 == 0 && encoded / 4 * 3 <= sizeof(decoded)) {
          length = EVP_DecodeBlock(decoded, (const unsigned char *)body, (int)encoded);
          if (length >= 0) {
            if (body[encoded - 1] == '=') length--;
            if (body[encoded - 2] == '=') length--;
          }
        }
        if (length == sizeof(expected) - 1 && !memcmp(decoded, expected, sizeof(expected) - 1)) {
          authenticated = 1;
          output(ssl,"<success xmlns='urn:ietf:params:xml:ns:xmpp-sasl'/>");
          puts(observe_auth ? "{\"event\":\"authenticated\"}" : "{\"event\":\"authenticated\",\"fixtureUser\":\"alex\"}"); fflush(stdout);
        } else { output(ssl,"<failure xmlns='urn:ietf:params:xml:ns:xmpp-sasl'><not-authorized/></failure>"); }
      } else if (observe_auth && !strncmp(buffer,"<authenticate",13)) {
        puts("{\"event\":\"sasl2-auth\"}");
        output(ssl,"<failure xmlns='urn:xmpp:sasl:2'><not-authorized xmlns='urn:ietf:params:xml:ns:xmpp-sasl'/></failure>");
      } else if (observe_auth && !strncmp(buffer,"<resume",7)) {
        puts("{\"event\":\"resume\"}");
      } else if (observe_auth && !strncmp(buffer,"<message",8)) {
        puts("{\"event\":\"message\"}");
      } else if (!strncmp(buffer,"<iq ",4)) {
        char id[128],type[16],reply[4096]; attribute(buffer,"id",id,sizeof(id)); attribute(buffer,"type",type,sizeof(type));
        if (!strcmp(type,"get") || !strcmp(type,"set")) {
          if (strstr(buffer,"urn:ietf:params:xml:ns:xmpp-bind")) snprintf(reply,sizeof(reply),"<iq xmlns='jabber:client' id='%s' type='result'><bind xmlns='urn:ietf:params:xml:ns:xmpp-bind'><jid>alex@%s/native-check</jid></bind></iq>",id,domain);
          else if (strstr(buffer,"http://jabber.org/protocol/disco#info")) snprintf(reply,sizeof(reply),"<iq xmlns='jabber:client' from='%s' id='%s' type='result'><query xmlns='http://jabber.org/protocol/disco#info'><identity category='server' type='im' name='TLS reporting fixture'/><feature var='jabber:iq:roster'/></query></iq>",domain,id);
          else if (strstr(buffer,"jabber:iq:roster")) snprintf(reply,sizeof(reply),"<iq xmlns='jabber:client' id='%s' type='result'><query xmlns='jabber:iq:roster'/></iq>",id);
          else snprintf(reply,sizeof(reply),"<iq xmlns='jabber:client' id='%s' type='result'/>",id);
          output(ssl,reply);
        }
      } else if (!strncmp(buffer,"<presence",9)) { puts("{\"event\":\"presence\"}"); fflush(stdout); }
      buffer[size]=saved; used-=size; memmove(buffer,buffer+size,used+1);
    }
    if (used==sizeof(buffer)-1) return;
  }
}
static unsigned int word(const unsigned char *p) {
  return (unsigned int)p[0] * 256 + p[1];
}
static void offered(SSL *ssl, unsigned int extension, int shares) {
  const unsigned char *p;
  size_t size;
  if (!SSL_client_hello_get0_ext(ssl, extension, &p, &size) || size < 2 || word(p) != size - 2) return;
  for (size_t i = 2; i + 2 <= size;) {
    unsigned int id = word(p + i);
    if (shares) {
      if (i + 4 > size || word(p + i + 2) > size - i - 4) return;
      i += 4 + word(p + i + 2);
    } else i += 2;
    printf("{\"event\":\"%s\",\"id\":%u}\n", shares ? "offered-share" : "offered-group", id);
  }
}
static int hello(SSL *ssl, int *alert, void *arg) {
  (void)alert; (void)arg;
  puts("{\"event\":\"client-hello\"}");
  offered(ssl, TLSEXT_TYPE_supported_groups, 0);
  offered(ssl, TLSEXT_TYPE_key_share, 1);
  const unsigned char *p;
  size_t size = SSL_client_hello_get0_ciphers(ssl, &p);
  for (size_t i = 0; i + 2 <= size; i += 2) {
    if (word(p + i) != 0xff) printf("{\"event\":\"offered-suite\",\"id\":%u}\n", word(p + i));
  }
  if (SSL_client_hello_get0_ext(ssl, TLSEXT_TYPE_supported_versions, &p, &size) && size > 1 && p[0] == size - 1) {
    for (size_t i = 1; i + 2 <= size; i += 2) printf("{\"event\":\"offered-version\",\"id\":%u}\n", word(p + i));
  }
  return SSL_CLIENT_HELLO_SUCCESS;
}
static int read_tag(int fd, const char *prefix) {
  // Read only through the closing angle bracket; no buffered reader may swallow TLS bytes.
  char tag[2048];
  while (1) {
    size_t i = 0;
    do {
      if (i + 1 == sizeof(tag) || read(fd, &tag[i], 1) != 1) return 0;
    } while (tag[i++] != '>');
    tag[i] = 0;
    if (!strncmp(tag, "<?xml ", 6)) continue;
    if (!strncmp(tag, "<auth ", 6)) puts("{\"event\":\"sasl-auth\"}");
    else if (!strncmp(tag, "<authenticate", 13)) puts("{\"event\":\"sasl2-auth\"}");
    else if (!strncmp(tag, "<resume", 7)) puts("{\"event\":\"resume\"}");
    else if (!strncmp(tag, "<message", 8)) puts("{\"event\":\"message\"}");
    return !strncmp(tag, prefix, strlen(prefix));
  }
}
static int send_plain(int fd, const char *s) {
  for (size_t remaining = strlen(s); remaining > 0;) {
    ssize_t n = write(fd, s, remaining);
    if (n <= 0) return 0;
    s += n; remaining -= (size_t)n;
  }
  return 1;
}
static int negotiate_starttls(int fd, const char *domain, const char *mode) {
  if (!read_tag(fd, "<stream:stream ")) return 0;
  char header[1024];
  snprintf(header, sizeof(header), "<stream:stream xmlns='jabber:client' xmlns:stream='http://etherx.jabber.org/streams' from='%s' id='fixture-plain' version='1.0'>", domain);
  if (!send_plain(fd, header)) return 0;
  if (!strcmp(mode, "omit-starttls")) {
    if (send_plain(fd, "<stream:features/>")) read_tag(fd, "</stream:stream>");
    return 0;
  }
  if (!send_plain(fd, "<stream:features><starttls xmlns='urn:ietf:params:xml:ns:xmpp-tls'><required/></starttls></stream:features>") || !read_tag(fd, "<starttls ")) return 0;
  puts("{\"event\":\"starttls-requested\"}");
  if (!strcmp(mode, "reject-starttls")) {
    if (send_plain(fd, "<failure xmlns='urn:ietf:params:xml:ns:xmpp-tls'/>")) read_tag(fd, "</stream:stream>");
    return 0;
  }
  return send_plain(fd, "<proceed xmlns='urn:ietf:params:xml:ns:xmpp-tls'/>");
}
int main(int argc,char **argv) {
  if (argc != 4 && argc != 8) {
    fprintf(stderr, "certificate key domain [direct|starttls|omit-starttls|reject-starttls group 1.2|1.3 bind-ipv4]\n"); return 2;
  }
  observe_auth = argc == 8;
  const char *mode = observe_auth ? argv[4] : "direct";
  const char *group = observe_auth ? argv[5] : "X25519MLKEM768";
  const char *version = observe_auth ? argv[6] : "1.3";
  if ((strcmp(mode,"direct") && strcmp(mode,"starttls") && strcmp(mode,"omit-starttls") && strcmp(mode,"reject-starttls")) ||
      (strcmp(version,"1.2") && strcmp(version,"1.3")) || strspn(argv[3], "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.-") != strlen(argv[3])) return 2;
  int tls_version = !strcmp(version, "1.2") ? TLS1_2_VERSION : TLS1_3_VERSION;
  setvbuf(stdout, NULL, _IOLBF, 0);
  signal(SIGPIPE,SIG_IGN);
  signal(SIGUSR1,drop_connection);
  signal(SIGUSR2,toggle_handshake);
  SSL_CTX *ctx=SSL_CTX_new(TLS_server_method());
  if (!ctx || SSL_CTX_set_min_proto_version(ctx,tls_version)!=1 || SSL_CTX_set_max_proto_version(ctx,tls_version)!=1 || SSL_CTX_set1_groups_list(ctx,group)!=1 || SSL_CTX_use_certificate_file(ctx,argv[1],SSL_FILETYPE_PEM)!=1 || SSL_CTX_use_PrivateKey_file(ctx,argv[2],SSL_FILETYPE_PEM)!=1) { ERR_print_errors_fp(stderr); return 2; }
  if (observe_auth) {
    SSL_CTX_set_client_hello_cb(ctx, hello, NULL);
    SSL_CTX_set_session_cache_mode(ctx, SSL_SESS_CACHE_OFF);
    SSL_CTX_set_options(ctx, SSL_OP_NO_TICKET);
    SSL_CTX_set_num_tickets(ctx, 0);
  }
  int listener=socket(AF_INET,SOCK_STREAM,0); int yes=1; setsockopt(listener,SOL_SOCKET,SO_REUSEADDR,&yes,sizeof(yes));
  struct sockaddr_in addr={.sin_family=AF_INET,.sin_addr.s_addr=htonl(INADDR_LOOPBACK),.sin_port=0};
  if (observe_auth && inet_pton(AF_INET, argv[7], &addr.sin_addr) != 1) return 2;
  if (bind(listener,(struct sockaddr *)&addr,sizeof(addr)) || listen(listener,8)) { perror("listen"); return 2; }
  socklen_t len=sizeof(addr); getsockname(listener,(struct sockaddr *)&addr,&len);
  printf("{\"event\":\"listening\",\"port\":%d}\n",ntohs(addr.sin_port)); fflush(stdout);
  unsigned int accepted_count=0;
  for (;;) {
    int fd=accept(listener,NULL,NULL); if (fd<0) return 2;
    active_fd=fd;
    unsigned int connection=++accepted_count;
    printf("{\"event\":\"accepted\",\"connection\":%u}\n",connection);
    if (hold_handshake) printf("{\"event\":\"handshake-held\",\"connection\":%u}\n",connection);
    sigset_t release, previous;
    sigemptyset(&release); sigaddset(&release, SIGUSR2);
    sigprocmask(SIG_BLOCK, &release, &previous);
    // Atomically unmask and sleep so a release between the check and wait cannot be lost.
    while (hold_handshake) sigsuspend(&previous);
    sigprocmask(SIG_SETMASK, &previous, NULL);
    struct timeval timeout={.tv_sec=15}; setsockopt(fd,SOL_SOCKET,SO_RCVTIMEO,&timeout,sizeof(timeout));
    SSL *ssl = NULL;
    if (!strcmp(mode,"direct") || negotiate_starttls(fd, argv[3], mode)) {
      ssl = SSL_new(ctx);
      if (!ssl || SSL_set_fd(ssl, fd) != 1) return 2;
    }
    if (ssl && SSL_accept(ssl)==1) {
      printf("{\"event\":\"negotiated\",\"version\":\"%s\",\"versionId\":%d,\"group\":\"%s\",\"suite\":\"%s\",\"suiteId\":%u}\n",SSL_get_version(ssl),SSL_version(ssl),SSL_get0_group_name(ssl),SSL_get_cipher_name(ssl),SSL_CIPHER_get_protocol_id(SSL_get_current_cipher(ssl))); fflush(stdout);
      if (!observe_auth) { timeout.tv_sec=0; setsockopt(fd,SOL_SOCKET,SO_RCVTIMEO,&timeout,sizeof(timeout)); }
      session(ssl,argv[3]);
    } else if (ssl) ERR_print_errors_fp(stderr);
    SSL_free(ssl); active_fd=-1; close(fd);
    printf("{\"event\":\"connection-ended\",\"connection\":%u}\n",connection); puts("{\"event\":\"closed\"}"); fflush(stdout);
  }
}
