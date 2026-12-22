package com.example.service2;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Configuration;
import org.springframework.web.servlet.config.annotation.CorsRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

/**
 * Lets pages in a browser call this service: the acceptance page (feclient, localhost:39993) and, later, its Jira
 * panel (a Forge app, served from Atlassian's domains). Without it the browser's preflight (OPTIONS) gets a 403 and
 * the page never sends the request. Other origins: CORS_ORIGINS, comma separated patterns.
 */
@Configuration
public class CorsConfig implements WebMvcConfigurer {

    private final String[] origins;

    CorsConfig(@Value("${cors.origins:http://localhost:39993,http://127.0.0.1:39993,https://*.atlassian.net,https://*.atlassian-dev.net}") String[] origins) {
        this.origins = origins;
    }

    @Override
    public void addCorsMappings(CorsRegistry registry) {
        registry.addMapping("/**")
                .allowedOriginPatterns(origins)
                .allowedMethods("GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS")
                .allowedHeaders("*")
                .exposedHeaders("*")
                // Chrome's Private Network Access: a page on a public site (the Jira panel) calling localhost
                .allowPrivateNetwork(true)
                .maxAge(600);
    }
}
